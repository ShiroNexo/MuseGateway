// Opt-in only. Default mode sends four text turns. --check-account tests one managed account.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadEnv } from "../../src/config/env.mjs";
import { PROJECT_ROOT } from "../../src/config/paths.mjs";

loadEnv();
const dir = await mkdtemp(join(tmpdir(), "muse-live-"));
const key = randomUUID();
const adminKey = randomUUID();
const checkAccount = process.argv[2] === "--check-account";
let server, pool, flush;
try {
    const accounts = join(dir, "accounts.json");
    const source = resolve(PROJECT_ROOT, process.env.MUSE_ACCOUNTS_FILE || "data/accounts.json");
    await copyFile(source, accounts);
    const sourceKey = await readFile(source + ".muse-cookie.key").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
    });
    if (sourceKey) await writeFile(accounts + ".muse-cookie.key", sourceKey, { mode: 0o600 });
    Object.assign(process.env, {
        MUSE_ORIGIN: "https://muse.ai",
        MUSE_ACCOUNTS_FILE: checkAccount ? join(dir, "new.json") : accounts,
        MUSE_COOKIE_FILE: join(dir, "none.txt"),
        MUSE_COOKIE: "",
        MUSE_COOKIES: "",
        MUSE_WEB_SEARCH_AUTO_PROVISION: "0",
        MUSE_WEB_SEARCH_CACHE_TTL_MS: "0",
        MUSE_DATA_DIR: dir,
        MUSE_THREAD_CACHE_FILE: join(dir, "threads.json"),
        MUSE_SESSION_USAGE_FILE: join(dir, "usage.json"),
        MUSE_REQUESTS_LOG_FILE: join(dir, "requests.jsonl"),
        MUSE_MEDIA_DIR: join(dir, "media"),
        MUSE_API_KEYS: key,
        MUSE_ADMIN_KEY: adminKey,
        MUSE_SESSION_ID: "",
        MUSE_MAX_FAILOVER: "0",
        MUSE_KEEPALIVE_MS: "0",
    });
    let selected;
    if (checkAccount) {
        const { AccountStore } = await import("../../src/accounts/accounts.mjs");
        const store = await new AccountStore(accounts).load();
        const enabled = store.list().filter((entry) => entry.enabled);
        selected = process.argv[3] ? store.findByLabelOrId(process.argv[3])
            : enabled.length === 1 ? enabled[0] : null;
        if (!selected?.enabled) throw Error("Specify one enabled account ID or label after --check-account");
        const mapping = JSON.parse(process.env.MUSE_WEB_SEARCH_ACCOUNTS || "{}");
        const target = mapping[selected.id] ?? mapping[selected.label];
        if (target?.space) process.env.MUSE_WEB_SEARCH_SPACE = target.space;
        if (target?.action) process.env.MUSE_WEB_SEARCH_ACTION = target.action;
        process.env.MUSE_WEB_SEARCH_ACCOUNTS = "{}";
    }
    const { handleRequest } = await import("../../src/api/router.mjs");
    ({ pool } = await import("../../src/accounts/service.mjs"));
    const { logs, flushRequestLogs } = await import("../../src/api/request-log.mjs");
    const { flushSessionUsage, flushThreadCache } = await import("../../src/sessions/state.mjs");
    flush = () => Promise.all([flushRequestLogs(), flushSessionUsage(), flushThreadCache()]);
    server = createServer(handleRequest);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    const user = randomUUID();
    async function turn(path, body) {
        const start = performance.now();
        const response = await fetch(base + path, {
            method: "POST",
            headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
            body: JSON.stringify({ model: "muse-chat", user, ...body }),
            signal: AbortSignal.timeout(120000),
        });
        const raw = await response.text();
        const log = logs.at(-1);
        console.log(path, body.stream ? "stream" : "json", response.status,
            Math.round(performance.now() - start) + "ms", log?.cache, "first_ms", log?.first_ms);
        if (!response.ok) {
            const account = pool.accounts.find((a) => a.lastErrorStage);
            console.error("Upstream stage", account?.lastErrorStage, "code", account?.lastErrorCode);
            throw Error("Live request failed");
        }
        if (!body.stream) return JSON.parse(raw);
        return raw.split(/\r?\n/).filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6)).map((data) => data === "[DONE]" ? data : JSON.parse(data));
    }
    if (checkAccount) await verifyAccount(base, selected);
    else if (process.argv[2] === "--threads") await verifyThreads(base);
    else await verifyText(turn);
} finally {
    server?.close();
    server?.closeAllConnections();
    pool?.closeAll();
    await flush?.();
    await rm(dir, { recursive: true, force: true });
}

async function viaMcp(base, name, args) {
    const bridge = spawn(process.execPath, [join(PROJECT_ROOT, "src/mcp.mjs")], {
        env: { ...process.env, MUSE_PORT: new URL(base).port, MUSE_MCP_API_KEY: key },
        stdio: ["pipe", "pipe", "inherit"],
    });
    const timer = setTimeout(() => bridge.kill(), 30000);
    const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
    const send = (msg) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    try {
        send({ id: 1, method: "initialize", params: {
            protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "live-test", version: "1" },
        } });
        assert.ok(JSON.parse((await lines.next()).value).result.capabilities.tools);
        send({ method: "notifications/initialized" });
        send({ id: 2, method: "tools/call", params: { name, arguments: args } });
        const response = JSON.parse((await lines.next()).value);
        if (!response.result || response.result.isError) throw Error("MCP call failed for " + name);
        return JSON.parse(response.result.content[0].text);
    } finally {
        const exited = bridge.exitCode === null && !bridge.signalCode ? once(bridge, "exit") : null;
        bridge.stdin.end();
        await exited;
        clearTimeout(timer);
    }
}

async function verifyThreads(base) {
    const alias = "test-" + randomUUID();
    const request = async (path, body) => {
        const r = await fetch(base + path, {
            method: body ? "POST" : "GET",
            headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
            body: JSON.stringify(body), signal: AbortSignal.timeout(120000),
        });
        if (!r.ok) throw Error("HTTP " + r.status + " on " + path.split("/")[2]);
        return r.json();
    };
    const deadline = Date.now() + 150000;
    let task = await viaMcp(base, "muse_send", {
        alias, async: true, message: "Remember the word marmot. Reply only with OK.",
    });
    while (["queued", "running"].includes(task.status) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 750));
        task = await request("/v1/chat/tasks/" + task.id);
    }
    if (task.error) {
        const { redactDiagnostic } = await import("../../src/diagnostics.mjs");
        console.error("Task failure", task.error.code, redactDiagnostic(task.error.message).split(":")[0].slice(0, 68));
    }
    assert.equal(task.status, "succeeded");
    console.log("Background chat passed");
    const next = await request("/v1/responses", {
        session_alias: alias, input: "What word did I ask you to remember? Answer in one word.",
    });
    assert.ok(/marmot/i.test(next.output_text));
    console.log("Alias continuation passed");
    const threads = await request("/v1/threads");
    assert.ok(threads.data.some((row) => row.alias === alias));
    const history = await viaMcp(base, "muse_history", { alias });
    console.log("History roles", history.data.map((row) => row.role));
    assert.ok(history.data.some((row) => row.role === "assistant" && /marmot/i.test(row.content)));
}

async function verifyText(turn) {
    const { logs } = await import("../../src/api/request-log.mjs");
    const chat = "/v1/chat/completions";
    const messages = [{ role: "user", content: "Remember the word zebra. Reply only with OK." }];
    const first = await turn(chat, { messages });
    const reply = first.choices[0].message.content;
    assert.ok(reply?.trim());
    const session = logs.at(-1).session;
    messages.push({ role: "assistant", content: reply },
        { role: "user", content: "What was the word? Answer with one word." });
    const chunks = await turn(chat, { messages, stream: true });
    assert.equal(chunks.pop(), "[DONE]");
    assert.ok(/\bzebra\b/i.test(chunks.map((c) => c.choices[0]?.delta?.content ?? "").join("")));
    assert.ok(logs.at(-1).session === session && logs.at(-1).cache === "delta:1");
    const responses = "/v1/responses";
    const previous = await turn(responses, { input: "Remember the word maple. Reply only with OK." });
    assert.equal(previous.status, "completed");
    assert.ok(previous.id && previous.output_text?.trim());
    const events = await turn(responses, {
        previous_response_id: previous.id, stream: true,
        input: "What was the word? Answer with one word.",
    });
    const completed = events.find((e) => e.type === "response.completed");
    assert.ok(/\bmaple\b/i.test(completed?.response?.output_text ?? ""));
    assert.equal(logs.at(-1).cache, "delta:1");
    console.log("Live chat and Responses continuation passed.");
}

async function verifyAccount(base, selected) {
    async function check(name, path, body, validate) {
        const start = performance.now();
        const response = await fetch(base + path, {
            method: body ? "POST" : "GET",
            headers: {
                Authorization: "Bearer " + (path.startsWith("/admin/") ? adminKey : key),
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(150000),
        });
        const result = await response.json();
        const ok = response.ok && validate(result);
        console.log(name, ok ? "PASS" : "FAIL", response.status,
            Math.round(performance.now() - start) + "ms", result.error?.code ?? "");
        if (!ok) process.exitCode = 1;
        return ok ? result : null;
    }
    const added = await check("Add + verify", "/admin/accounts",
        { label: selected.label, cookie: selected.cookie },
        (r) => r.verified && r.account.enabled && pool.accounts.length === 1);
    if (!added) return;
    const id = added.account.id;
    const path = "/admin/accounts/" + id;
    await check("Test", path + "/test", {}, (r) => r.ok);
    await check("Diagnose", path + "/diagnose", {}, (r) => r.probe?.ok && r.status?.connected);
    await check("Quota", path + "/quota", undefined, (r) => r.object === "quota.upstream" && r.account_id === id);
    await check("Web search", "/v1/tools/web-search", {
        account: id, query: "Node.js official documentation", limit: 2,
    }, (r) => r.account === selected.label && !r.cached && r.results?.length > 0);
    await check("Function calling", "/v1/chat/completions", {
        model: "muse-chat", user: randomUUID(),
        messages: [{ role: "user", content: "Call echo_word once with word set to maple." }],
        tools: [{ type: "function", function: {
            name: "echo_word", description: "Return the supplied word.",
            parameters: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
        } }],
        tool_choice: "required", parallel_tool_calls: false,
    }, (r) => {
        const call = r.choices[0].message.tool_calls?.[0]?.function;
        return call?.name === "echo_word" && JSON.parse(call.arguments).word === "maple";
    });
}
