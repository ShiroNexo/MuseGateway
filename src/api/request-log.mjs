import { redactDiagnostic } from "../diagnostics.mjs";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { logKeyId } from "./auth.mjs";
import { REQUEST_LOG_FILE, MAX_LOG } from "../config/settings.mjs";

export const STARTED = Date.now();
export const logs = [];
export const flushRequestLogs = () => requestLogWrite;
let requestLogWrite = Promise.resolve();
let requestLogErrorShown = false;
async function loadRequestLogs() {
    await mkdir(dirname(REQUEST_LOG_FILE), { recursive: true });
    const input = createReadStream(REQUEST_LOG_FILE, { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let rewrite = false;
    let terminated = true;
    input.on("data", (chunk) => { terminated = chunk.endsWith("\n"); });
    try {
        for await (const line of lines) {
            let entry;
            try {
                entry = JSON.parse(line);
            } catch {}
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                rewrite = true;
                continue;
            }
            // Older logs contained raw key prefixes. Discard them on migration.
            if (entry.key != null && !/^[a-f0-9]{12}$/.test(entry.key)) {
                entry.key = null;
                rewrite = true;
            }
            const safeError = redactDiagnostic(entry.error);
            if (safeError !== entry.error) {
                entry.error = safeError;
                rewrite = true;
            }
            logs.push(entry);
            if (logs.length >= 2 * MAX_LOG) {
                logs.splice(0, MAX_LOG);
                rewrite = true;
            }
        }
    } catch (e) {
        if (e.code !== "ENOENT")
            console.error(`request log load failed: ${e.message}`);
        return;
    }
    if (logs.length > MAX_LOG) {
        logs.splice(0, logs.length - MAX_LOG);
        rewrite = true;
    }
    if (rewrite || !terminated) await replaceLog(logs);
}
async function replaceLog(entries) {
    const tmp = `${REQUEST_LOG_FILE}.${process.pid}.tmp`;
    await writeFile(tmp, entries.map((e) => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
    await rename(tmp, REQUEST_LOG_FILE);
}
await loadRequestLogs();
let diskRows = logs.length;
function appendRequestLog(entry) {
    logs.push(entry);
    if (logs.length > MAX_LOG) logs.splice(0, logs.length - MAX_LOG);
    // Capture the snapshot before queueing so later appends cannot be duplicated.
    const snapshot = ++diskRows >= 2 * MAX_LOG ? logs.slice() : null;
    if (snapshot) diskRows = snapshot.length;
    const line = snapshot ? null : JSON.stringify(entry) + "\n";
    requestLogWrite = requestLogWrite
        .then(() => snapshot ? replaceLog(snapshot) : appendFile(REQUEST_LOG_FILE, line, { mode: 0o600 }))
        .catch((e) => {
            if (!requestLogErrorShown) {
                requestLogErrorShown = true;
                console.error(`request log write failed: ${e.message}`);
            }
        });
}
export const totals = {
    requests: 0,
    errors: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    images: 0,
    by_key: Object.create(null),
};
const ipOf = (req) =>
    String(
        req.headers["cf-connecting-ip"] ??
            req.headers["x-forwarded-for"] ??
            req.socket.remoteAddress ??
            "",
    )
        .split(",")[0]
        .trim();
export function baseRequestLog(req, path, started) {
    return {
        ts: started,
        ms: 0,
        first_ms: null,
        first_payload: null,
        upstream_first_ms: null,
        method: req.method,
        path,
        status: 200,
        model: null,
        account: null,
        session: null,
        uid: null,
        cache: null,
        stream: null,
        finish_reason: null,
        tool: null,
        tool_calls: 0,
        tools_count: 0,
        tools_tokens: 0,
        tools_file: null,
        sandbox: null,
        resolution: null,
        error: null,
        usage: { in: 0, out: 0, images: 0 },
        key: req.remoteKeyId ?? logKeyId(req),
        ip: req.remotePolicy ? req.socket.remoteAddress : ipOf(req),
    };
}
export function isRequestFailure(entry) {
    return entry.status >= 400 || Boolean(entry.error);
}

export function recordRequestLog(entry) {
    if (entry.error) entry = { ...entry, error: redactDiagnostic(entry.error) };
    const u = entry.usage ?? {};
    totals.requests++;
    if (isRequestFailure(entry)) totals.errors++;
    totals.prompt_tokens += u.in ?? 0;
    totals.completion_tokens += u.out ?? 0;
    totals.images += u.images ?? 0;
    const k = entry.key ?? "anonymous";
    const tk = (totals.by_key[k] ??= {
        requests: 0,
        errors: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        images: 0,
    });
    tk.requests++;
    if (isRequestFailure(entry)) tk.errors++;
    tk.prompt_tokens += u.in ?? 0;
    tk.completion_tokens += u.out ?? 0;
    tk.images += u.images ?? 0;
    appendRequestLog(entry);
}
export function shouldLogRequest(req, path) {
    if (req.method === "POST" && /^\/admin\/spaces\/playground\/(image|video|edit)$/.test(path)) return true;
    if (!path.startsWith("/v1/") || path.startsWith("/v1/chat/tasks/")) return false;
    if (
        req.method === "GET" &&
        (path === "/v1/models" ||
            path.startsWith("/v1/media/") ||
            path === "/v1/threads" || path.startsWith("/v1/threads/") ||
            path.startsWith("/v1/images/generations/"))
    )
        return false;
    return true;
}
