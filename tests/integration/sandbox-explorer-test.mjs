import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "muse-sandbox-explorer-"));
const adminKey = "sandbox-test-admin";
const limit = 128 * 1024;
Object.assign(process.env, {
    MUSE_API_KEYS: "sandbox-test-client",
    MUSE_ADMIN_KEY: adminKey,
    MUSE_DATA_DIR: dir,
    MUSE_ACCOUNTS_FILE: join(dir, "accounts.json"),
    MUSE_REQUESTS_LOG_FILE: join(dir, "requests.jsonl"),
    MUSE_THREAD_CACHE_FILE: join(dir, "threads.json"),
    MUSE_SESSION_USAGE_FILE: join(dir, "usage.json"),
    MUSE_MEDIA_DIR: join(dir, "media"),
    MUSE_COOKIE_FILE: join(dir, "no-cookie.txt"),
});

let server;
try {
    const { pool } = await import("../../src/accounts/service.mjs");
    const { handleRequest } = await import("../../src/api/router.mjs");

    const calls = [];
    let stat = { kind: "file", size: 11, modified_ms: 1700000000000 };
    let content = Buffer.from("<b>text</b>");
    const account = (id, enabled = true) => ({
        id,
        label: "Duplicate labels must not affect selection",
        enabled,
        exclusive: (run) => run(),
        connect: async () => ({
            async fsList(path) {
                calls.push([id, "list", path]);
                if (path === "workspace/missing") {
                    throw Object.assign(Error("private upstream error"), { status: 404 });
                }
                return { entries: [
                    { name: "notes #1.md", type: "file", size: 11, modifiedAt: "2025-01-01T12:00:00Z" },
                    { name: "archive", type: "directory", size: 0 },
                    { name: "huge.txt", type: "file", size: limit + 1 },
                    { name: "../untrusted.txt", type: "file", size: 8 },
                ] };
            },
            async fsStat({ path }) {
                calls.push([id, "stat", path]);
                return stat;
            },
            async fsRaw(path, { maxBytes }) {
                calls.push([id, "raw", path, maxBytes]);
                if (content.byteLength > maxBytes)
                    throw Object.assign(Error("large response"), { code: "response_too_large" });
                return content;
            },
        }),
    });
    pool.accounts = [account("one"), account("two"), account("disabled", false)];

    server = http.createServer(handleRequest).listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port + "/admin/sandbox/";
    async function get(kind, params, status, key = adminKey, method = "GET") {
        const response = await fetch(base + kind + "?" + new URLSearchParams(params), {
            method,
            headers: key ? { Authorization: "Bearer " + key } : {},
        });
        const result = await response.json();
        assert.equal(response.status, status, JSON.stringify(result));
        assert.equal(response.headers.get("cache-control"), "no-store");
        return result;
    }

    await get("entries", { account_id: "two" }, 401, "");
    await get("entries", { account_id: "two" }, 401, "sandbox-test-client");
    await get("entries", { account_id: "two" }, 404, adminKey, "POST");
    await get("entries", {}, 400);
    await get("entries", { account_id: "missing" }, 404);
    await get("entries", { account_id: "disabled" }, 404);
    for (const path of ["workspaces", "workspace/../other", "workspace/.", "workspace//", "workspace\\other", "workspace/\0"]) {
        await get("entries", { account_id: "two", path }, 400);
    }
    assert.equal(calls.length, 0);

    const listed = await get("entries", { account_id: "two" }, 200);
    assert.deepEqual(calls.at(-1), ["two", "list", "workspace"]);
    assert.deepEqual(listed.entries.map((entry) => [entry.name, entry.previewable, entry.downloadable]), [
        ["notes #1.md", true, true], ["archive", false, false], ["huge.txt", false, true],
    ]);
    const missing = await get("entries", { account_id: "two", path: "workspace/missing" }, 404);
    assert.doesNotMatch(missing.error.message, /private upstream/);

    const params = { account_id: "two", path: "workspace/notes #1.md" };
    const preview = await get("preview", params, 200);
    assert.equal(preview.text, "<b>text</b>");
    assert.deepEqual(calls.slice(-2), [
        ["two", "stat", params.path], ["two", "raw", params.path, limit],
    ]);

    await get("preview", { ...params, path: "workspace/image.png" }, 415);
    stat = { kind: "directory", size: 0 };
    await get("preview", params, 415);
    assert.equal(calls.at(-1)[1], "stat");
    stat = { kind: "file", size: limit + 1 };
    await get("preview", params, 413);
    assert.equal(calls.at(-1)[1], "stat");
    stat = { kind: "file", size: 1 };
    content = Buffer.alloc(limit + 1);
    await get("preview", params, 413);
    content = Buffer.from([0xff]);
    await get("preview", params, 415);
    content = Buffer.from([0]);
    await get("preview", params, 415);
    const downloadLimit = 8 * 1024 * 1024;
    const downloadParams = { account_id: "two", path: "workspace/sample (test).bin" };
    await get("download", downloadParams, 401, "sandbox-test-client");
    await get("download", { ...downloadParams, account_id: "disabled" }, 404);
    await get("download", { ...downloadParams, path: "workspace/../sample.bin" }, 400);
    stat = { kind: "directory", size: 0 };
    await get("download", downloadParams, 415);
    stat = { kind: "file", size: downloadLimit + 1 };
    await get("download", downloadParams, 413);
    assert.equal(calls.at(-1)[1], "stat");
    stat = { kind: "file", size: 2 };
    content = Buffer.alloc(downloadLimit + 1);
    await get("download", downloadParams, 413);
    content = Buffer.from([0, 255]);
    const downloadResponse = await fetch(base + "download?" + new URLSearchParams(downloadParams), {
        headers: { Authorization: "Bearer " + adminKey },
    });
    assert.equal(downloadResponse.status, 200);
    assert.equal(downloadResponse.headers.get("content-type"), "application/octet-stream");
    assert.equal(downloadResponse.headers.get("content-disposition"), "attachment; filename*=UTF-8''sample%20%28test%29.bin");
    assert.equal(downloadResponse.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await downloadResponse.arrayBuffer()), content);
    assert.deepEqual(calls.at(-1), ["two", "raw", downloadParams.path, downloadLimit]);

    console.log("Sandbox Explorer checks passed.");
} finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
}
