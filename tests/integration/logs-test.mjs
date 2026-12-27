// Persistent request-log test (no Muse network): spawn, log, restart, verify JSONL restore.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildPrompt } from "../../src/api/openai.mjs";
import { overviewFromLogs } from "../../public/dashboard/overview-usage.js";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = 18697;
const KEY = "logs-test-key";
const base = `http://127.0.0.1:${PORT}`;
const tempDir = mkdtempSync(join(tmpdir(), "muse-logs-"));
const requestsFile = join(tempDir, "requests.jsonl");
const env = {
    ...process.env,
    MUSE_PORT: String(PORT),
    MUSE_HOST: "127.0.0.1",
    MUSE_API_KEY: KEY,
    MUSE_ADMIN_KEY: KEY,
    MUSE_ORIGIN: "http://127.0.0.1:1",
    MUSE_COOKIE: "session=fake",
    MUSE_COOKIE_FILE: join(here, "no-such-cookie-file.txt"),
    MUSE_ACCOUNTS_FILE: join(tempDir, "accounts.json"),
    MUSE_REQUESTS_LOG_FILE: requestsFile,
    MUSE_MAX_LOG: "5",
    MUSE_WARM_POOL: "0",
    MUSE_KEEPALIVE_MS: "0",
    MUSE_MAX_FAILOVER: "0",
    MUSE_COOKIE_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    MUSE_DATA_DIR: tempDir,
    MUSE_THREAD_CACHE_FILE: join(tempDir, "thread-cache.json"),
    MUSE_SESSION_USAGE_FILE: join(tempDir, "session-usage.json"),
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const auth = { Authorization: `Bearer ${KEY}` };

function start() {
    const child = spawn(process.execPath, [join(here, "..", "..", "src", "server.mjs")], {
        env,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    return { child, getOut: () => out };
}

async function waitUp() {
    for (let i = 0; i < 60; i++) {
        try {
            const r = await fetch(`${base}/healthz`);
            if (r.ok) return;
        } catch {}
        await wait(100);
    }
    throw Error("server not up");
}

async function stop(child) {
    // Windows terminates immediately on SIGTERM, skipping the flush handler.
    if (child.connected) child.disconnect();
    await Promise.race([
        new Promise((r) => child.once("exit", r)),
        wait(2000).then(() => child.kill("SIGKILL")),
    ]);
}

let first = null;
let second = null;
try {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const samples = [0.5, 3, 12, 36].map((age, index) => ({
        uid: index === 0 ? "initial" : "sample-" + index,
        ts: now - age * day,
        status: index === 0 ? 200 : 500,
        account: "test-account",
        key: "old-key",
        error: index ? "auth_token=old-test-secret" : null,
        model: "muse-chat",
        usage: { in: 8, out: 4, images: 1 },
    }));
    writeFileSync(requestsFile, samples.map((entry) => JSON.stringify(entry)).join("\n"));
    first = start();
    await waitUp();
    for (const [window, requests, buckets] of [["24h", 1, 24], ["7d", 2, 7], ["30d", 3, 30], ["all", 4, 19]]) {
        const quotaRes = await fetch(base + "/admin/quota?activity=1&window=" + window, { headers: auth });
        assert.equal(quotaRes.status, 200);
        const quota = await quotaRes.json();
        assert.equal(quota.window, window);
        assert.deepEqual(quota.recent, {
            requests, errors: requests - 1, prompt_tokens: 8 * requests,
            completion_tokens: 4 * requests, images: requests,
        });
        assert.deepEqual(quota.by_account["test-account"], quota.recent);
        assert.deepEqual(quota.by_model["muse-chat"], quota.recent);
        assert.equal(quota.activity.counts.length, buckets);
        assert.equal(quota.activity.counts.reduce((sum, value) => sum + value, 0), requests);
        const fallback = overviewFromLogs(samples, window, quota.activity.end);
        assert.deepEqual(fallback.activity, quota.activity);
        assert.deepEqual(fallback.recent, quota.recent);
        assert.deepEqual({ ...fallback.by_account }, quota.by_account);
        assert.deepEqual({ ...fallback.by_model }, quota.by_model);
    }
    for (let i = 0; i < 2; i++) {
        const r = await fetch(`${base}/v1/models`, { headers: auth });
        assert.equal(r.status, 200);
    }
    const r = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: "muse-chat",
            messages: [{ role: "user", content: "hi" }],
            tools: [
                {
                    type: "function",
                    function: {
                        name: "lookup_docs",
                        description: "lookup",
                        parameters: { type: "object", properties: {} },
                    },
                },
            ],
        }),
    });
    assert.equal(r.status, 502);
    await wait(200);
    const lines = readFileSync(requestsFile, "utf8").trim().split(/\r?\n/);
    assert.ok(lines.length >= 1);
    assert.equal(JSON.parse(lines[0]).uid, "initial");
    const records = lines.map((line) => JSON.parse(line));
    assert.equal(
        records.some((x) => x.path === "/v1/models"),
        false,
    );
    const toolCall = records.find((x) => x.path === "/v1/chat/completions");
    assert.match(toolCall.key, /^[a-f0-9]{12}$/);
    assert.ok(!lines.join("").includes(KEY.slice(0, 8)));
    assert.ok(!lines.join("").includes("old-key"));
    assert.ok(!lines.join("").includes("old-test-secret"));
    assert.equal(toolCall.tools_count, 1);
    assert.ok(toolCall.tools_tokens > 0);
    assert.ok(
        toolCall.tools_file.startsWith(
            `workspace/.muse-meta/sessions/${toolCall.session}/tools-`,
        ),
    );
    assert.equal(toolCall.stream, false);
    const scopedPrompt = buildPrompt(
        [{ role: "user", content: "hi" }],
        [{ type: "function", function: { name: "x", parameters: {} } }],
        {
            catalogPath: toolCall.tools_file,
            helperPath: `workspace/.muse-meta/sessions/${toolCall.session}/toolcall.js`,
        },
    );
    assert.match(
        scopedPrompt,
        new RegExp(
            `workspace/\\.muse-meta/sessions/${toolCall.session}/toolcall\\.js`,
        ),
    );
    assert.doesNotMatch(scopedPrompt, /workspace\/toolcall\.js/);
    const flushRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: "muse-chat",
            user: "flush-check",
            messages: [{ role: "user", content: "flush" }],
        }),
    });
    assert.equal(flushRes.status, 502);
    await stop(first.child);
    first = null;

    second = start();
    await waitUp();
    const res = await fetch(`${base}/admin/requests?limit=10`, {
        headers: auth,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.storage.persisted, true);
    assert.equal(body.storage.file, "requests.jsonl");
    assert.equal(body.storage.max, 5);
    assert.ok(body.data.length >= 2);
    assert.ok(body.data.some((x) => x.uid === "flush-check"));
    const restored = body.data.find(
        (x) => x.path === "/v1/chat/completions" && x.tools_count === 1,
    );
    assert.ok(restored);
    assert.equal(restored.tools_count, 1);
    assert.ok(restored.tools_tokens > 0);
    assert.ok(
        restored.tools_file.startsWith(
            `workspace/.muse-meta/sessions/${restored.session}/tools-`,
        ),
    );
    assert.equal(restored.stream, false);
    assert.ok(restored.error);
    const stats = await fetch(base + "/admin/stats", { headers: auth }).then((res) => res.json());
    assert.equal(stats.window, "last_5_requests");
    for (let i = 0; i < 13; i++) {
        const response = await fetch(base + "/v1/fixture-" + i, {
            method: "POST", headers: { Authorization: "Bearer untrusted" + i },
        });
        assert.equal(response.status, 401);
    }
    await stop(second.child);
    second = null;
    const compacted = readFileSync(requestsFile, "utf8").trim().split(/\r?\n/).map(JSON.parse);
    assert.ok(compacted.length >= 5 && compacted.length < 10);
    assert.ok(compacted.every((row) => row.key === null));
    assert.deepEqual(compacted.slice(-5).map((row) => row.path),
        [8, 9, 10, 11, 12].map((i) => "/v1/fixture-" + i));
    console.log("logs persistence ok");
} finally {
    if (first) await stop(first.child);
    if (second) await stop(second.child);
    rmSync(tempDir, { recursive: true, force: true });
}
