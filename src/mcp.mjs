// Local stdio bridge. The running gateway owns all Muse accounts and sessions.
import { createInterface } from "node:readline";
import Ajv from "ajv";
import { loadEnv } from "./config/env.mjs";

loadEnv();
const port = Number(process.env.MUSE_PORT ?? 18610);
const key = (process.env.MUSE_MCP_API_KEY ?? process.env.MUSE_API_KEYS ??
    process.env.MUSE_API_KEY ?? "").split(",")[0].trim();
if (!key || !Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("Set MUSE_MCP_API_KEY or MUSE_API_KEY and a valid MUSE_PORT.");
    process.exit(1);
}
const base = "http://127.0.0.1:" + port;
const ajv = new Ajv({ ownProperties: true });
const alias = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$" };
const task = { type: "string", pattern: "^chattask_[a-f0-9]{24}$" };
const limit = { type: "integer", minimum: 1, maximum: 100 };
const tools = new Map();
function tool(name, description, properties, required, request) {
    const inputSchema = { type: "object", properties, required, additionalProperties: false };
    tools.set(name, { definition: { name, description, inputSchema }, validate: ajv.compile(inputSchema), request });
}

tool("muse_send", "Send text to Muse. Supply an alias to continue a named thread. Set async to return a task ID.", {
    message: { type: "string", minLength: 1, maxLength: 100000, pattern: "\\S" },
    alias, async: { type: "boolean" },
}, ["message"], (args) => ["/v1/chat/completions", "POST", {
    model: "muse-chat", messages: [{ role: "user", content: args.message }],
    session_alias: args.alias, async: args.async,
}]);
tool("muse_task", "Check the status and result of a background chat.", { id: task }, ["id"],
    ({ id }) => ["/v1/chat/tasks/" + id]);
tool("muse_cancel", "Request cancellation of a background chat.", { id: task }, ["id"],
    ({ id }) => ["/v1/chat/tasks/" + id, "DELETE"]);
tool("muse_threads", "List named threads for this gateway key.", {}, [], () => ["/v1/threads"]);
tool("muse_history", "Read recent text messages from a named Muse thread.", { alias, limit }, ["alias"],
    (args) => ["/v1/threads/" + args.alias + "/history?limit=" + (args.limit ?? 20)]);
tool("muse_web_search", "Search the web using the configured Muse Space. This can provision the Space if enabled.", {
    query: { type: "string", minLength: 1, maxLength: 500 },
    limit: { ...limit, maximum: 50 },
}, ["query"], (args) => ["/v1/tools/web-search", "POST", args]);

const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const fail = (id, code, message) => write({ id, error: { code, message } });
const active = new Map();
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
let initialized = false;

async function callTool(id, params) {
    const spec = tools.get(params?.name);
    const args = params?.arguments ?? {};
    if (!spec || !spec.validate(args)) return fail(id, -32602, "Unknown tool or invalid arguments");
    if (active.has(id)) return fail(id, -32600, "Duplicate request ID");
    if (active.size >= 32) return fail(id, -32000, "Too many active requests");
    const controller = new AbortController();
    active.set(id, controller);
    let text, isError;
    try {
        const [path, method = "GET", body] = spec.request(args);
        const response = await fetch(base + path, {
            method, redirect: "error", body: JSON.stringify(body),
            headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]),
        });
        const data = await response.json();
        text = JSON.stringify(data);
        isError = !response.ok;
    } catch (e) {
        isError = true;
        text = e.name === "TimeoutError" ? "Gateway timed out" : "Could not reach the local Muse gateway";
    } finally {
        active.delete(id);
    }
    if (!controller.signal.aborted)
        write({ id, result: { content: [{ type: "text", text }], isError } });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); }
    catch { return fail(null, -32700, "Parse error"); }
    if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string")
        return fail(null, -32600, "Invalid request");
    const { id, method, params } = msg;
    if (id === undefined) {
        if (method === "notifications/cancelled") active.get(params?.requestId)?.abort();
        return;
    }
    if (typeof id !== "string" && !Number.isSafeInteger(id))
        return fail(null, -32600, "Invalid request ID");
    if (method === "ping") return write({ id, result: {} });
    if (method === "initialize") {
        if (typeof params?.protocolVersion !== "string") return fail(id, -32602, "Missing protocolVersion");
        initialized = true;
        return write({ id, result: {
            protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
            capabilities: { tools: {} }, serverInfo: { name: "muse-gateway", version: "0.1.0" },
        } });
    }
    if (!initialized) return fail(id, -32002, "Initialize the server first");
    if (method === "tools/list")
        return write({ id, result: { tools: Array.from(tools.values(), (t) => t.definition) } });
    if (method === "tools/call") return void callTool(id, params);
    return fail(id, -32601, "Method not found");
});
input.on("close", () => {
    for (const controller of active.values()) controller.abort();
});
