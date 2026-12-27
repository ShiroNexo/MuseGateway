import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "muse-room-replay-"));
const key = "room-replay-test";
Object.assign(process.env, {
    MUSE_API_KEYS: key,
    MUSE_ADMIN_KEY: key,
    MUSE_DATA_DIR: dir,
    MUSE_ACCOUNTS_FILE: join(dir, "accounts.json"),
    MUSE_REQUESTS_LOG_FILE: join(dir, "requests.jsonl"),
    MUSE_THREAD_CACHE_FILE: join(dir, "threads.json"),
    MUSE_SESSION_USAGE_FILE: join(dir, "usage.json"),
    MUSE_MEDIA_DIR: join(dir, "media"),
    MUSE_COOKIE_FILE: join(dir, "no-cookie.txt"),
});
delete process.env.MUSE_SESSION_ID;

let server;
try {
    const { pool } = await import("../../src/accounts/service.mjs");
    const { handleRequest } = await import("../../src/api/router.mjs");
    const { flushThreadCache, flushSessionUsage } = await import("../../src/sessions/state.mjs");
    const { flushRequestLogs } = await import("../../src/api/request-log.mjs");
    const calls = [];
    const checks = [];
    const missing = new Set();
    const failing = new Set();
    pool.accounts = [{ label: "fixture", enabled: true, cooldownUntil: 0 }];
    pool.sessionExists = async (id, account) => {
        checks.push({ id, account });
        if (failing.has(id)) throw Object.assign(Error("Unavailable"), { code: "fixture_unavailable" });
        return !missing.has(id);
    };
    pool.chat = async (options) => {
        calls.push(options);
        const text = options.prompt.includes("ROOM_NEW_E")
            ? "ROOM_REPLY_F"
            : "ROOM_OLD_D";
        return { text, account: "fixture", session_id: options.session_id };
    };

    server = http.createServer(handleRequest);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
    const user = (content) => ({ role: "user", content });
    const assistant = (content) => ({ role: "assistant", content });
    const a = user("ROOM_OLD_A");
    const b = assistant("ROOM_OLD_B");
    const c = user("ROOM_OLD_C");
    const d = assistant("ROOM_OLD_D");
    const e = user("ROOM_NEW_E");
    const f = assistant("ROOM_REPLY_F");
    const g = user("ROOM_NEW_G");
    const definition = { name: "read_demo_label", parameters: { type: "object" } };
    const tool = { type: "function", function: definition };

    const post = async (path, body, status = 200) => {
        const response = await fetch(base + path, {
            method: "POST", headers, body: JSON.stringify({ model: "muse-chat", ...body }),
        });
        const result = await response.json();
        assert.equal(response.status, status, JSON.stringify(result.error ?? {}));
        return result;
    };
    const chat = (label, messages, status) =>
        post("/v1/chat/completions", { user: label, messages, tools: [tool] }, status);

    try {
        await chat("existing-room", [a, b, c]);
        const existing = calls.at(-1);
        await chat("existing-room", [a, b, c, d, e]);
        const delta = calls.at(-1);
        assert.equal(checks.at(-1).id, existing.session_id);
        assert.equal(delta.session_id, existing.session_id);
        assert.equal(delta.toolCatalog.path, existing.toolCatalog.path);
        assert.match(delta.prompt, /ROOM_NEW_E/);
        assert.match(delta.prompt, /Tool-call reminder/);
        assert.doesNotMatch(delta.prompt, /ROOM_OLD_|Available client tools/);

        await chat("deleted-room", [a, b, c]);
        const deleted = calls.at(-1);
        missing.add(deleted.session_id);
        await chat("deleted-room", [a, b, c, d, e]);
        const replay = calls.at(-1);
        assert.equal(checks.at(-1).id, deleted.session_id);
        assert.notEqual(replay.session_id, deleted.session_id);
        assert.notEqual(replay.toolCatalog.path, deleted.toolCatalog.path);
        assert.equal(replay.needTools, true);
        assert.match(replay.prompt, /Available client tools/);
        assert.ok(replay.prompt.includes(replay.toolCatalog.path));
        assert.match(replay.prompt, /ROOM_OLD_A[\s\S]*ROOM_OLD_B[\s\S]*ROOM_OLD_C[\s\S]*ROOM_OLD_D[\s\S]*ROOM_NEW_E/);

        await chat("deleted-room", [a, b, c, d, e, f, g]);
        const next = calls.at(-1);
        assert.equal(checks.at(-1).id, replay.session_id);
        assert.equal(next.session_id, replay.session_id);
        assert.match(next.prompt, /ROOM_NEW_G/);
        assert.doesNotMatch(next.prompt, /ROOM_OLD_|ROOM_NEW_E/);

        await chat("unreachable-room", [a, b, c]);
        failing.add(calls.at(-1).session_id);
        const beforeFailure = calls.length;
        const failure = await chat("unreachable-room", [a, b, c, d, e], 502);
        assert.equal(failure.error.code, "fixture_unavailable");
        assert.equal(calls.length, beforeFailure);

        const response = await post("/v1/responses", {
            user: "response-room", input: [a, b, c], tools: [{ type: "function", ...definition }],
        });
        const deletedResponse = calls.at(-1);
        missing.add(deletedResponse.session_id);
        await post("/v1/responses", {
            user: "response-room", previous_response_id: response.id, input: [e],
            tools: [{ type: "function", ...definition }],
        });
        const responseReplay = calls.at(-1);
        assert.notEqual(responseReplay.session_id, deletedResponse.session_id);
        assert.match(responseReplay.prompt, /ROOM_OLD_A[\s\S]*ROOM_OLD_B[\s\S]*ROOM_OLD_C[\s\S]*ROOM_OLD_D[\s\S]*ROOM_NEW_E/);

        const logs = await fetch(base + "/admin/requests?limit=30", { headers }).then(res => res.json());
        const missingLog = logs.data.find(row => row.uid === "deleted-room" && row.cache === "full-replay");
        assert.equal(missingLog?.session, deleted.session_id);
        assert.equal(missingLog?.upstream_session, replay.session_id);
        assert.ok(missingLog.tools_tokens > 0);
    } finally {
        await new Promise(resolve => server.close(resolve));
        server = null;
        await Promise.all([flushThreadCache(), flushSessionUsage(), flushRequestLogs()]);
    }
    console.log("Existing-room delta, missing-room replay, and replacement-room continuation verified.");
} finally {
    if (server) server.close();
    await rm(dir, { recursive: true, force: true });
}
