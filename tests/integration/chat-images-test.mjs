import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const root = await mkdtemp(join(tmpdir(), "muse-chat-images-"));
const project = join(root, "project");
await mkdir(project);
Object.assign(process.env, {
    MUSE_API_KEYS: "test-key",
    MUSE_ADMIN_KEY: "test-admin",
    MUSE_PUBLIC_BASE: "http://gateway.test/",
    MUSE_ACCOUNTS_FILE: join(root, "accounts.json"),
    MUSE_COOKIE: "session=fake",
    MUSE_COOKIE_FILE: join(root, "no-cookie.txt"),
    MUSE_DATA_DIR: root,
    MUSE_MEDIA_DIR: join(root, "media"),
    MUSE_REQUESTS_LOG_FILE: join(root, "requests.jsonl"),
    MUSE_SESSION_USAGE_FILE: join(root, "session-usage.json"),
    MUSE_THREAD_CACHE_FILE: join(root, "thread-cache.json"),
    MUSE_SANDBOX_ROOTS: project,
});

const { handleRequest } = await import("../../src/api/router.mjs");
const { pool } = await import("../../src/accounts/service.mjs");
const { flushRequestLogs } = await import("../../src/api/request-log.mjs");
const { flushSessionUsage, flushThreadCache } = await import("../../src/sessions/state.mjs");

const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=",
    "base64",
);
const path = "workspace/images/result.png";
let reads = 0;
pool.readFile = async (account, remote) => {
    assert.equal(account, "image-account");
    assert.equal(remote, path);
    reads++;
    return png;
};
pool.chat = async ({ prompt, onText, onMessage }) => {
    const text = "Here you go.";
    onText?.(text);
    onMessage?.(text);
    const reply = { account: "image-account", text };
    if (!prompt.includes("Generate")) return reply;
    return {
        ...reply,
        resources: [{ kind: "image", mime_type: "image/png", metadata: JSON.stringify({ path }) }],
        done: { payload: { resources: [{ mime_type: "image/png", uri: `sandbox://${path}` }] } },
    };
};
pool.fsAccount = () => ({ label: "image-account" });
pool.fsMkdir = async () => {};
pool.fsList = async () => ({ entries: [] });
const remoteFiles = new Map();
pool.fsWrite = async (path, bytes) => remoteFiles.set(path, bytes);
pool.fsRead = async (path) => remoteFiles.get(path);

async function request(url, body, expected = 200, key = "test-key") {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.headers = { authorization: "Bearer " + key };
    req.socket = { remoteAddress: "127.0.0.1" };
    req.method = body ? "POST" : "GET";
    req.url = url;
    const res = new EventEmitter();
    const chunks = [];
    res.setHeader = () => {};
    res.writeHead = (status, headers) => {
        res.statusCode = status;
        res.headers = headers;
        res.headersSent = true;
    };
    res.write = (chunk) => chunks.push(Buffer.from(chunk));
    res.end = (chunk) => {
        if (chunk) res.write(chunk);
        res.writableEnded = true;
        res.emit("finish");
    };
    await handleRequest(req, res);
    const result = Buffer.concat(chunks);
    assert.equal(res.statusCode, expected, result.toString());
    return { result, headers: res.headers, images: res._log?.usage?.images };
}

try {
    const messages = [{ role: "user", content: "Generate an image of a tree." }];
    for (const model of ["muse-chat", "muse", "muse-sandbox", "muse-sandbox-write"]) {
        for (const stream of [false, true]) {
            const { result, images: imageCount } = await request("/v1/chat/completions", {
                model,
                messages,
                stream,
                sandbox: { local_dir: project },
            });
            let images;
            if (stream) {
                const events = result.toString().match(/^data: .+$/gm).map((line) => line.slice(6));
                assert.equal(events.pop(), "[DONE]");
                const choices = events.map((event) => JSON.parse(event).choices[0]);
                assert.equal(choices.pop().finish_reason, "stop");
                assert.equal(choices.map(({ delta }) => delta.content ?? "").join(""), "Here you go.");
                assert.ok(choices.every(({ finish_reason }) => finish_reason === null));
                images = choices.flatMap(({ delta }) => delta.images ?? []);
            } else {
                const completion = JSON.parse(result);
                assert.equal(completion.model, model);
                const { message, finish_reason: finish } = completion.choices[0];
                assert.equal(finish, "stop");
                assert.equal(message.content, "Here you go.");
                images = message.images;
            }
            assert.equal(images.length, 1);
            assert.equal(imageCount, 1);
            assert.equal(images[0].type, "image_url");
            const url = new URL(images[0].image_url.url);
            assert.equal(url.origin, "http://gateway.test");
            assert.match(url.pathname, /^\/v1\/media\/img_.*\.png$/);
            const media = await request(url.pathname);
            assert.equal(media.headers["Content-Type"], "image/png");
            assert.deepEqual(media.result, png);
        }
    }

    const plain = await request("/v1/chat/completions", {
        model: "muse-chat",
        messages: [{ role: "user", content: "Hello." }],
    });
    assert.deepEqual(JSON.parse(plain.result).choices[0].message, { role: "assistant", content: "Here you go." });
    assert.equal(plain.images, 0);

    await request("http://[", null, 400);
    const before = await readdir(process.env.MUSE_MEDIA_DIR);
    const generated = await request("/v1/images/generations", {
        prompt: "A tree",
        response_format: "b64_json",
    });
    assert.equal(JSON.parse(generated.result).data[0].b64_json, png.toString("base64"));
    assert.equal(reads, 9);
    assert.deepEqual(await readdir(process.env.MUSE_MEDIA_DIR), before);
    pool.chat = async () => ({
        account: "image-account",
        resources: [path, "workspace/images/extra.png"].map((uri) => ({
            kind: "image", mime_type: "image/png", uri,
        })),
    });
    const single = await request("/v1/images/generations", { prompt: "one", n: 1 });
    assert.equal(JSON.parse(single.result).data.length, 1);
    assert.equal(reads, 10);
    const playground = "/admin/spaces/playground";
    await request(playground + "/image", { prompt: "A tree" }, 401);
    await request(playground + "/image", { prompt: " " }, 400, "test-admin");
    const image = await request(playground + "/image", { prompt: "A tree" }, 200, "test-admin");
    assert.match(JSON.parse(image.result).data[0].url, /\/v1\/media\/img_[a-f0-9]{24}\.png$/);
    const reference = `data:image/png;base64,${png.toString("base64")}`;
    const edit = { prompt: "Make the background blue", image: reference };
    await request(playground + "/edit", edit, 401);
    await request(playground + "/edit", { ...edit, image: "https://example.com/image.png" }, 400, "test-admin");
    await request(playground + "/edit", { ...edit, image: reference.replace("image/png", "image/jpeg") }, 400, "test-admin");
    const imageChat = pool.chat;
    pool.chat = async ({ prompt, items }) => {
        assert.match(prompt, /Edit the attached image.*background blue/);
        assert.deepEqual(items, [
            { type: "text", text: prompt },
            { type: "image", mime_type: "image/png", data_base64: png.toString("base64"), filename: "reference.png" },
        ]);
        return imageChat({ prompt: "Generate fixture image" });
    };
    const edited = await request(playground + "/edit", edit, 200, "test-admin");
    const editedMedia = await request(new URL(JSON.parse(edited.result).data[0].url).pathname);
    assert.deepEqual(editedMedia.result, png);
    const mp4 = Buffer.from("fixture video data");
    pool.readFile = async () => mp4;
    pool.chat = async ({ prompt }) => {
        assert.match(prompt, /Duration: 3 seconds.*16:9/);
        return {
            account: "image-account",
            resources: [{ kind: "video", mime_type: "video/mp4", uri: "workspace/videos/example.mp4" }],
        };
    };
    const video = await request(playground + "/video", { prompt: "An ocean", seconds: 3, size: "16:9" }, 200, "test-admin");
    const videoUrl = new URL(JSON.parse(video.result).data[0].url);
    const media = await request(videoUrl.pathname);
    assert.equal(media.headers["Content-Type"], "video/mp4");
    assert.deepEqual(media.result, mp4);
    const mp3 = Buffer.from([0xff, 0xf3, 0x00, 0x01]);
    pool.pick = () => ({
        exclusive: run => run(),
        connect: async () => ({
            request: async ({ path, body }) => {
                assert.equal(path, "/voice/speak");
                assert.deepEqual(JSON.parse(body), { text: "Hello", format: "mp3", voice_id: "avocado_v2:MAI_01" });
                return { status: 200, body: mp3, headers: [{ key: "content-type", value: "audio/mpeg" }] };
            },
        }),
    });
    const speech = { input: "Hello", voice: "alloy" };
    await request(playground + "/speech", speech, 401);
    const audio = await request(playground + "/speech", speech, 200, "test-admin");
    assert.equal(audio.headers["Content-Type"], "audio/mpeg");
    assert.deepEqual(audio.result, mp3);
    console.log("Chat image and admin playground image, video, and speech responses passed.");
} finally {
    await Promise.all([flushRequestLogs(), flushSessionUsage(), flushThreadCache()]);
    await rm(root, { recursive: true, force: true });
}
