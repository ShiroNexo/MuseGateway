import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const dir = await mkdtemp(join(tmpdir(), "muse-threads-"));
const key = "first-fixture-key";
const other = "second-fixture-key";
const admin = "admin-fixture-key";
Object.assign(process.env, {
    MUSE_DATA_DIR: dir, MUSE_API_KEYS: key + "," + other, MUSE_ADMIN_KEY: admin,
    MUSE_ACCOUNTS_FILE: join(dir, "accounts.json"), MUSE_COOKIE_FILE: join(dir, "none"),
    MUSE_COOKIE: "", MUSE_COOKIES: "", MUSE_SESSION_ID: "",
    MUSE_REQUESTS_LOG_FILE: join(dir, "log.jsonl"), MUSE_MEDIA_DIR: join(dir, "media"),
    MUSE_THREAD_CACHE_FILE: join(dir, "threads.json"), MUSE_SESSION_USAGE_FILE: join(dir, "usage.json"),
    MUSE_WEB_SEARCH_SPACE: "fixture", MUSE_WEB_SEARCH_ACTION: "webSearch",
    MUSE_WEB_SEARCH_AUTO_PROVISION: "0", MUSE_WEB_SEARCH_ACCOUNTS: "{}",
});
const { pool } = await import("../../src/accounts/service.mjs");
const { handleRequest } = await import("../../src/api/router.mjs");
const { flushRequestLogs, logs } = await import("../../src/api/request-log.mjs");
const { flushSessionUsage, flushThreadCache } = await import("../../src/sessions/state.mjs");
const calls = [];
let requested;
const client = {
    async history(query) {
        requested = query;
        return { events: [
            { role: "user", content: "hello" },
            { event_name: "message.assistant", payload: { display_text: "Bearer private-value" } },
            { role: "assistant", session_id: "other", content: "wrong thread" },
        ] };
    },
    async request() {
        return { status: 200, body: Buffer.from(JSON.stringify({ ok: true, data: {
            rawJson: JSON.stringify({ results: [{ title: "Fixture", url: "https://example.org" }] }),
        } })) };
    },
};
pool.accounts = [{ id: "test", label: "Test", enabled: true, cooldownUntil: 0,
    exclusive: (fn) => fn(), connect: async () => client }];
pool.sessionExists = async () => true;
pool.chat = async (options) => {
    calls.push(options);
    if (options.prompt.includes("BLOCK")) await delay(20000, null, { signal: options.signal });
    if (options.prompt.includes("FAIL")) throw Error("Bearer private-value");
    return { account: "Test", text: "fixture reply", session_id: options.session_id };
};
const server = createServer(handleRequest).listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
const base = "http://127.0.0.1:" + port;
async function request(path, status, { token = key, body, method = body ? "POST" : "GET" } = {}) {
    const res = await fetch(base + path, {
        method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    if (status === 202) assert.equal(res.headers.get("location"), "/v1/chat/tasks/" + data.id);
    return data;
}
const chat = "/v1/chat/completions";
const input = (content, extra = {}) => ({
    session_alias: "project", messages: [{ role: "user", content }], ...extra,
});
async function waitForTask(path, status) {
    for (let i = 0; i < 50; i++) {
        const result = await request(path, 200);
        if (result.status === status) return result;
        await delay(10);
    }
    assert.fail("Task did not reach " + status);
}

let child;
try {
    await request(chat, 400, { body: input("hi", { async: true, stream: true }) });
    await request(chat, 400, { body: input("hi", { session_alias: "../invalid" }) });
    await request(chat, 400, { body: input("hi", { session_id: "conflict" }) });
    const accepted = await request(chat, 202, { body: input("hello", { async: true }) });
    const path = "/v1/chat/tasks/" + accepted.id;
    assert.equal(accepted.status, "queued");
    const result = await waitForTask(path, "succeeded");
    assert.equal(result.result.choices[0].message.content, "fixture reply");
    assert.equal(logs.filter((row) => row.status === 200).length, 1);
    await request(path, 404, { token: other });
    await request(path, 404, { token: other, method: "DELETE" });
    const first = calls.at(-1).session_id;
    const history = "/v1/threads/project/history";
    await request(history, 404, { token: other });
    assert.equal(requested, undefined);
    await request(history + "?limit=0", 400);
    const events = await request(history + "?limit=1", 200);
    assert.equal(requested.session_id, first);
    assert.equal(events.data.length, 1);
    assert.equal(events.data[0].content, "Bearer [REDACTED]");
    const adminHistory = "/admin/sessions/" + first + "/history";
    await request(adminHistory, 401);
    await request(adminHistory, 200, { token: admin });
    assert.deepEqual((await request("/v1/threads", 200, { token: other })).data, []);
    await request(chat, 200, { body: input("other message"), token: other });
    assert.notEqual(calls.at(-1).session_id, first);
    await request("/v1/responses", 200, { body: { input: "continue", session_alias: "project" } });
    assert.equal(calls.at(-1).session_id, first);
    assert.doesNotMatch(calls.at(-1).prompt, /hello/);
    await flushThreadCache();
    const saved = await readFile(process.env.MUSE_THREAD_CACHE_FILE, "utf8");
    assert.ok(saved.includes(first) && !saved.includes(key));
    pool.accounts[0].label = "Renamed";
    await request(history, 200);
    const beforeRename = calls.length;
    pool.accounts[0].enabled = false;
    await request(history, 404);
    await request(chat, 503, { body: input("disabled account") });
    assert.equal(calls.length, beforeRename);
    pool.accounts[0].enabled = true;
    pool.accounts[0].label = "Test";
    const failed = await request(chat, 202, { body: input("FAIL", { async: true }) });
    const failure = await waitForTask("/v1/chat/tasks/" + failed.id, "failed");
    assert.doesNotMatch(failure.error.message, /private-value/);

    child = spawn(process.execPath, [join(import.meta.dirname, "../../src/mcp.mjs")], {
        env: { ...process.env, MUSE_PORT: String(port), MUSE_MCP_API_KEY: key },
        stdio: ["pipe", "pipe", "inherit"],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    async function rpc(method, params) {
        send({ id: ++id, method, params });
        const timer = setTimeout(() => child.kill(), 5000);
        try {
            const { value } = await lines.next();
            const message = JSON.parse(value);
            assert.equal(message.id, id);
            return message;
        } finally { clearTimeout(timer); }
    }
    async function invoke(name, args) {
        const { result } = await rpc("tools/call", { name, arguments: args });
        assert.equal(result.isError, false, result.content[0].text);
        return JSON.parse(result.content[0].text);
    }
    const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
    assert.ok(init.result.capabilities.tools);
    send({ method: "notifications/initialized" });
    assert.equal((await rpc("tools/list")).result.tools.length, 6);
    assert.equal((await rpc("tools/call", { name: "muse_history", arguments: { alias: "../bad" } })).error.code, -32602);
    assert.equal((await invoke("muse_threads", {})).data[0].alias, "project");
    assert.equal((await invoke("muse_history", { alias: "project" })).data.length, 2);
    const task = await invoke("muse_send", { message: "BLOCK", alias: "waiting", async: true });
    await waitForTask("/v1/chat/tasks/" + task.id, "running");
    assert.equal((await invoke("muse_task", { id: task.id })).status, "running");
    const queued = await invoke("muse_send", { message: "must not run", alias: "waiting", async: true });
    const count = calls.length;
    assert.equal((await invoke("muse_task", { id: queued.id })).status, "queued");
    await invoke("muse_cancel", { id: queued.id });
    await waitForTask("/v1/chat/tasks/" + queued.id, "cancelled");
    assert.equal(calls.length, count);
    assert.equal((await invoke("muse_cancel", { id: task.id })).status, "cancelling");
    await waitForTask("/v1/chat/tasks/" + task.id, "cancelled");
    assert.equal((await invoke("muse_web_search", { query: "fixture" })).account, "Test");
    const blocked = [];
    for (let i = 0; i < 8; i++) {
        const job = await request(chat, 202, {
            body: input("BLOCK", { async: true, session_alias: "busy-" + i }),
        });
        blocked.push("/v1/chat/tasks/" + job.id);
    }
    await request(chat, 429, { body: input("over limit", { async: true }) });
    for (const path of blocked) {
        await request(path, 200, { method: "DELETE" });
        await waitForTask(path, "cancelled");
    }
    const exited = once(child, "exit");
    child.stdin.end();
    assert.equal((await exited)[0], 0);
    console.log("Background chat, scoped aliases, history and six MCP tools passed.");
} finally {
    if (child && child.exitCode === null) child.kill();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await Promise.all([flushRequestLogs(), flushSessionUsage(), flushThreadCache()]);
    await rm(dir, { recursive: true, force: true });
}
