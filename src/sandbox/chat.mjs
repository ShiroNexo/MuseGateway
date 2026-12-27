import { redactDiagnostic } from "../diagnostics.mjs";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { pool } from "../accounts/service.mjs";
import { sha } from "../api/auth.mjs";
import { upstreamStatus, markStreamPayload, markUpstreamText, undeliveredText, sendJson, sendError, sseWrite } from "../api/http.mjs";
import { rid } from "../api/ids.mjs";
import { chatReplyImages } from "../api/media.mjs";
import { usageOf, toolCallDelta, parseModelReply, chatEcho } from "../api/openai-format.mjs";
import { buildPrompt, createStreamTextFilter, normalizeMessages } from "../api/openai.mjs";
import { toolCatalogFor } from "../api/tool-catalog.mjs";
import { prepareToolPolicy } from "../api/tool-policy.mjs";
import { prepareOutputFormat, turnInstructions } from "../api/output-format.mjs";
import { PROJECT_ROOT } from "../config/paths.mjs";
import {
    SANDBOX_MODELS,
    SANDBOX_WRITE_MODELS,
    SANDBOX_MAX_FILES,
    SANDBOX_MAX_BYTES,
    SANDBOX_CHAT_TIMEOUT_MS,
} from "../config/settings.mjs";
import { pullNativeChanges, syncNativeProject } from "./sandbox-sync.mjs";
import {
    uidOf,
    threadCache,
    acquireSessionLock,
    withSessionLock,
    explicitSessionId,
    findNativeThread,
    findNativeProjectThread,
    recordNativeTurn,
} from "../sessions/state.mjs";

function sandboxAllowedRoots() {
    const explicit = process.env.MUSE_SANDBOX_ROOTS;
    const roots = explicit
        ? explicit.split(/[;\r\n]+/)
        : [
              PROJECT_ROOT,
              resolve(process.cwd()),
              ...(process.env.MUSE_SANDBOX_ROOT
                  ? [resolve(PROJECT_ROOT, process.env.MUSE_SANDBOX_ROOT)]
                  : []),
          ];
    return roots
        .filter((s) => typeof s === "string" && s.trim())
        .map((s) => resolve(s.trim()));
}
export function isSandboxModel(model) {
    return (
        typeof model === "string" &&
        SANDBOX_MODELS.has(model.trim().toLowerCase())
    );
}
function isSandboxWriteModel(model) {
    return (
        typeof model === "string" &&
        SANDBOX_WRITE_MODELS.has(model.trim().toLowerCase())
    );
}
function containsPath(parent, child) {
    const rel = relative(parent, child);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

async function sandboxRootFor(req, body) {
    const header = req.headers["x-muse-sandbox-root"];
    const explicit = [
        body?.sandbox?.local_dir,
        body?.sandbox?.root,
        body?.sandbox_root,
        typeof header === "string" ? header : null,
    ].find((v) => typeof v === "string" && v.trim());
    const defaultRoot = process.env.MUSE_SANDBOX_ROOT
        ? resolve(PROJECT_ROOT, process.env.MUSE_SANDBOX_ROOT)
        : PROJECT_ROOT;
    const root = resolve(explicit ?? defaultRoot);
    if (process.env.MUSE_SANDBOX_ROOTS?.trim()) {
        for (const parent of sandboxAllowedRoots()) {
            if (!containsPath(parent, root)) continue;
            const [base, actual] = await Promise.all([realpath(parent), realpath(root)])
                .catch(() => []);
            if (base && containsPath(base, actual)) return actual;
        }
        throw Object.assign(Error(`sandbox root is not allowed: ${root}`), {
            status: 403,
            code: "sandbox_root_denied",
        });
    }
    return root;
}
function sandboxSlug(root) {
    return (
        basename(root)
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/^[-_.]+|[-_.]+$/g, "")
            .slice(0, 48) || "project"
    );
}
function normalizeSandboxRemote(raw) {
    const remote = String(raw)
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
    if (
        !/^workspace\/projects\/[A-Za-z0-9._/-]+$/.test(remote) ||
        remote.split("/").some((s) => !s || s === "." || s === "..")
    )
        throw Object.assign(
            Error("sandbox remote_dir must be under workspace/projects/"),
            { status: 400 },
        );
    return remote;
}
function sandboxRemoteOverride(req, body) {
    const header = req.headers["x-muse-sandbox-dir"];
    const raw = [
        body?.sandbox?.remote_dir,
        body?.sandbox_remote_dir,
        typeof header === "string" ? header : null,
        process.env.MUSE_SANDBOX_DIR,
    ].find((v) => typeof v === "string" && v.trim());
    return raw ? normalizeSandboxRemote(raw) : null;
}
function sandboxRemoteFor(root, session_id) {
    return `workspace/projects/${sandboxSlug(root)}/${session_id}`;
}
const SANDBOX_INTERNAL_TOOLS = new Set([
    "read",
    "edit",
    "write",
    "multiedit",
    "patch",
    "apply_patch",
    "glob",
    "grep",
    "list",
    "bash",
]);
function sandboxClientTools(tools) {
    if (!Array.isArray(tools)) return [];
    return tools.filter((t) => {
        const name = t?.function?.name ?? t?.name;
        return (
            typeof name === "string" &&
            name &&
            !SANDBOX_INTERNAL_TOOLS.has(name.toLowerCase())
        );
    });
}

function sandboxClientToolsPrompt(clientTools, catalogPath, helperPath) {
    if (!clientTools.length || !catalogPath) return "";
    const helper = String(helperPath ?? "workspace/toolcall.js").replace(
        /^~\/+/,
        "",
    );
    return `\n\nClient tools available (${clientTools.length}): the JSON definitions (name, description, JSON Schema parameters) are stored in the sandbox at ~/${catalogPath}. Read that file with your sandbox shell before calling any listed tool. Use these client tools only when the task cannot be done with the sandbox shell; never use a client tool to read, search, or modify project files. To call one of these tools, run this helper with the JSON payload on stdin:\nnode ~/${helper} <<'TOOLCALL'\n{"name":"<tool_name>","arguments":{...}}\nTOOLCALL\nReply with ONLY the helper's stdout and wait for the next message containing the Tool result.`;
}
function sandboxNativePrompt(
    messages,
    remote,
    readOnly,
    clientTools = [],
    catalogPath = null,
    helperPath = null,
    turnInstruction = "",
) {
    const visible = (Array.isArray(messages) ? messages : []).filter(
        (m) => m && m.role !== "system" && m.role !== "developer",
    );
    const task = buildPrompt(visible.length ? visible : messages, null);
    const rules = readOnly
        ? "This is read-only exploration: do not modify project files."
        : "You may modify/create/delete project files only inside this project directory. Changes are synced back to the caller after you finish; never delete secrets or the whole project, and do not run destructive commands outside the project.";
    return `Project files are already synced into your Muse sandbox at ~/${remote}.\nUse your own Linux sandbox shell directly (for example ls, find, grep/rg, sed, cat, wc, head) to inspect the project files. Do NOT ask the caller to read files, do NOT emit OpenAI tool calls or tool-call markup for project files, and do not invent file contents. ${rules} Local paths mentioned in the task under the project root map to ~/${remote}. Finish with your final report or answer only.${sandboxClientToolsPrompt(clientTools, catalogPath, helperPath)}${turnInstruction ? "\n\n" + turnInstruction : ""}\n\nTask:\n${task}`;
}
function sanitizeNativeReply(text) {
    return String(text ?? "")
        .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|<\/[^>]+>|$)/g, "")
        .replace(
            /<\/?(?:atem:[^>\s]+|invoke|function_calls|parameter)[^>]*>/gi,
            "",
        )
        .trim();
}
export async function handleSandboxChat(req, res, body) {
    const messages = body.messages;
    if (!Array.isArray(messages) || !messages.length)
        return sendError(res, 400, "messages must be a non-empty array");
    const norm = normalizeMessages(messages);
    const uid = uidOf(body);
    const policy = prepareToolPolicy(body, sandboxClientTools(body.tools));
    const clientTools = policy.tools ?? [];
    const format = prepareOutputFormat(body.response_format, "response_format");
    const instructions = turnInstructions(policy, format);
    const useTools = clientTools.length > 0;
    const model =
        typeof body.model === "string" && body.model
            ? body.model
            : "muse-sandbox";
    const id = rid("chatcmpl-");
    const created = Math.floor(Date.now() / 1000);
    const stream = body.stream === true;
    const readOnly = !isSandboxWriteModel(model);
    res._log = {
        model,
        uid,
        session: null,
        cache: readOnly ? "sandbox-native" : "sandbox-native-write",
        tool: null,
        stream,
        finish_reason: null,
        first_ms: null,
        tool_calls: 0,
        tools_count: clientTools.length,
        tools_tokens: 0,
        tools_file: null,
    };
    const ac = new AbortController();
    res.on("close", () => {
        if (!res.writableEnded) ac.abort();
    });
    let root, remote, manifestPath, accountLabel, turnStarted, session_id;
    let baseline;
    let nativeMatched = null;
    let releaseProjectLock = null;
    let toolCatalog = null;
    let toolCatalogPath = null;
    let toolTokens = 0;
    try {
        root = await sandboxRootFor(req, body);
        releaseProjectLock = await acquireSessionLock(`sandbox-local:${root}`);
        if (res.destroyed || res.writableEnded) {
            releaseProjectLock();
            releaseProjectLock = null;
            return;
        }
        const releaseProject = () => {
            const release = releaseProjectLock;
            releaseProjectLock = null;
            release?.();
        };
        res.once("finish", releaseProject);
        res.once("close", releaseProject);
        const slug = sandboxSlug(root);
        const remoteOverride = sandboxRemoteOverride(req, body);
        const explicit = explicitSessionId(req, body);
        if (remoteOverride) {
            remote = remoteOverride;
            if (!explicit) nativeMatched = findNativeThread(norm, uid, remote);
        } else if (explicit) {
            session_id = explicit;
            const base = `workspace/projects/${slug}`;
            const perSession = `${base}/${explicit}`;
            const cached = threadCache[explicit];
            remote =
                cached?.native &&
                (cached.remote === base || cached.remote === perSession)
                    ? cached.remote
                    : perSession;
        } else {
            nativeMatched = findNativeProjectThread(norm, uid, slug);
            if (nativeMatched) {
                session_id = nativeMatched.sid;
                remote = nativeMatched.remote;
            } else {
                session_id = randomUUID();
                remote = sandboxRemoteFor(root, session_id);
            }
        }
        if (!session_id)
            session_id = explicit ?? nativeMatched?.sid ?? randomUUID();
        let acct = nativeMatched?.account
            ? pool.sessionAccountUsable(nativeMatched.account)
            : null;
        if (nativeMatched && !acct) {
            nativeMatched = null;
            if (!remoteOverride && !explicit) {
                session_id = randomUUID();
                remote = sandboxRemoteFor(root, session_id);
            }
        }
        acct ??= pool.fsAccount();
        accountLabel = acct.label;
        res._log.account = accountLabel;
        res._log.session = session_id;
        if (useTools) {
            toolCatalog = toolCatalogFor(clientTools, session_id);
            toolCatalogPath = toolCatalog?.path ?? null;
            toolTokens = toolCatalog?.tokens ?? 0;
            res._log.tools_tokens = toolTokens;
            res._log.tools_file = toolCatalogPath;
        }
        res._log.sandbox = {
            remote_dir: remote,
            ...(useTools
                ? {
                      tools_file: toolCatalogPath,
                      tools_count: clientTools.length,
                  }
                : {}),
        };
        manifestPath = `workspace/.muse-sync/${sha(remote).toString("hex").slice(0, 16)}.json`;
        const sync = await withSessionLock(`sandbox-sync:${remote}`, () =>
            syncNativeProject({
                fs: {
                    list: (p) => pool.fsList(p, accountLabel),
                    read: (p, options) => pool.fsRead(p, accountLabel, options),
                    write: (p, b, o) =>
                        pool.fsWrite(p, b, { ...o, label: accountLabel }),
                    mkdir: (p) => pool.fsMkdir(p, accountLabel),
                },
                localDir: root,
                remoteDir: remote,
                manifestPath,
                onBaseline: (snapshot) => { baseline = snapshot; },
                maxFiles: SANDBOX_MAX_FILES,
                maxBytes: SANDBOX_MAX_BYTES,
            }),
        );
        res._log.sandbox = {
            ...(res._log.sandbox ?? {}),
            remote_dir: remote,
            count: sync.count,
            uploaded: sync.uploaded,
            skipped: sync.skipped,
            bytes: sync.bytes_uploaded,
            stale: sync.stale,
        };
        if (useTools) {
            res._log.sandbox.tools_file = toolCatalogPath;
            res._log.sandbox.tools_count = clientTools.length;
        }
    } catch (e) {
        res._log.error = e.message;
        return sendError(
            res,
            e.status ?? (e.code === "no_account" ? 503 : 502),
            e.message ?? "sandbox sync failed",
            e.status ? "invalid_request_error" : "upstream_error",
            e.code ?? null,
        );
    }
    let promptMessages = messages;
    if (nativeMatched) {
        const tail = messages.slice(nativeMatched.len);
        if (tail.length) promptMessages = tail;
        else {
            const lastUser = [...messages]
                .reverse()
                .find((m) => m?.role === "user");
            promptMessages = lastUser ? [lastUser] : messages.slice(-1);
        }
        res._log.sandbox.continuation = true;
    }
    res._log.session = session_id;
    const prompt = sandboxNativePrompt(
        promptMessages,
        remote,
        readOnly,
        clientTools,
        toolCatalogPath,
        toolCatalog?.helperPath ?? null,
        instructions,
    );
    if (!prompt.trim()) return sendError(res, 400, "empty prompt");
    const parseNative = (r) => {
        const parsed = parseModelReply(r, policy, format);
        return {
            text: format ? parsed.text : sanitizeNativeReply(parsed.text ?? ""),
            calls: parsed.calls ?? [],
            source: parsed.source ?? null,
        };
    };
    const recordNative = (echoText, calls, r) => {
        const echo = echoText || calls?.length ? chatEcho(echoText, calls) : [];
        recordNativeTurn(session_id, norm, echo, r, uid, remote);
    };
    const pullBack = async () => {
        if (readOnly) return;
        const pulled = await withSessionLock(`sandbox-sync:${remote}`, () =>
            pullNativeChanges({
                fs: {
                    list: (p) => pool.fsList(p, accountLabel),
                    read: (p, options) => pool.fsRead(p, accountLabel, options),
                    write: (p, b, o) =>
                        pool.fsWrite(p, b, { ...o, label: accountLabel }),
                    mkdir: (p) => pool.fsMkdir(p, accountLabel),
                },
                localDir: root,
                remoteDir: remote,
                manifestPath,
                baseline,
                since: turnStarted - 3000,
                maxFiles: SANDBOX_MAX_FILES,
                maxBytes: SANDBOX_MAX_BYTES,
            }),
        );
        res._log.sandbox.pull = {
            count: pulled.count,
            created: pulled.created,
            modified: pulled.modified,
            deleted: pulled.deleted,
            skipped: pulled.skipped,
            bytes: pulled.bytes_pulled,
        };
    };

    if (!stream) {
        try {
            turnStarted = Date.now();
            const r = await pool.chat({
                prompt,
                needTools: useTools,
                signal: ac.signal,
                session_id,
                accountLabel,
                timeoutMs: SANDBOX_CHAT_TIMEOUT_MS,
                toolCatalog: useTools ? toolCatalog : null,
            });
            res._log.account = r.account;
            const parsed = parseNative(r);
            await pullBack();
            res._log.tool = parsed.source;
            res._log.finish_reason = parsed.calls.length
                ? "tool_calls"
                : "stop";
            res._log.tool_calls = parsed.calls.length;
            recordNative(parsed.text ?? "", parsed.calls, r);
            const images = await chatReplyImages(req, r);
            const u = usageOf(prompt, parsed.text, toolTokens, parsed.calls);
            res._log.usage = {
                in: u.prompt_tokens,
                out: u.completion_tokens,
                images: images.length,
            };
            const message = {
                role: "assistant",
                content: parsed.text || (parsed.calls.length ? null : ""),
            };
            if (parsed.calls.length)
                message.tool_calls = parsed.calls.map((c) => ({
                    id: c.id,
                    type: "function",
                    function: { name: c.name, arguments: c.arguments },
                }));
            if (images.length) message.images = images;
            return sendJson(res, 200, {
                id,
                object: "chat.completion",
                created,
                model,
                choices: [
                    {
                        index: 0,
                        message,
                        finish_reason: parsed.calls.length
                            ? "tool_calls"
                            : "stop",
                    },
                ],
                usage: {
                    prompt_tokens: u.prompt_tokens,
                    completion_tokens: u.completion_tokens,
                    total_tokens: u.total_tokens,
                },
            });
        } catch (e) {
            res._log.error = e.message;
            return sendError(
                res,
                e.status ?? upstreamStatus(e),
                e.message ?? "upstream error",
                e.status ? "invalid_request_error" : "upstream_error",
                e.code ?? null,
            );
        }
    }

    res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
    });
    const includeUsage = body.stream_options?.include_usage === true;
    const chunk = (delta, finish = null, usage = null) => {
        if (delta.content) markStreamPayload(res, "text");
        else if (delta.tool_calls?.length) markStreamPayload(res, "tool_call");
        else if (delta.images?.length) markStreamPayload(res, "image");
        sseWrite(
            res,
            JSON.stringify({
                id,
                object: "chat.completion.chunk",
                created,
                model,
                choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }],
                ...(includeUsage ? { usage } : {}),
            }),
        );
    };
    const keepalive = setInterval(
        () => !res._log.first_payload && res.write(": keepalive\n\n"),
        15000,
    );
    try {
        chunk({ role: "assistant", content: "" });
        let streamedAny = false;
        let needSep = false;
        let emittedFull = "";
        const filter = createStreamTextFilter();
        const emitText = (text) => {
            if (!text) return;
            const piece = (streamedAny && needSep ? "\n\n" : "") + text;
            chunk({ content: piece });
            emittedFull += piece;
            streamedAny = true;
            needSep = false;
        };
        const onText = (t) => {
            markUpstreamText(res, t);
            if (!format) emitText(filter.feed(t));
        };
        const onMessage = () => {
            if (!format) emitText(filter.finish());
            needSep = true;
        };
        turnStarted = Date.now();
        const r = await pool.chat({
            prompt,
            needTools: useTools,
            signal: ac.signal,
            session_id,
            accountLabel,
            timeoutMs: SANDBOX_CHAT_TIMEOUT_MS,
            toolCatalog: useTools ? toolCatalog : null,
            onText,
            onMessage,
        });
        res._log.account = r.account;
        const parsed = parseNative(r);
        await pullBack();
        res._log.tool = parsed.source;
        res._log.finish_reason = parsed.calls.length ? "tool_calls" : "stop";
        res._log.tool_calls = parsed.calls.length;
        const rest = undeliveredText(parsed.text, emittedFull);
        if (rest) {
            chunk({ content: rest });
            emittedFull += rest;
        }
        recordNative(emittedFull, parsed.calls, r);
        if (parsed.calls.length)
            for (const [i, c] of parsed.calls.entries())
                chunk({ tool_calls: [toolCallDelta(i, c)] });
        const images = await chatReplyImages(req, r);
        if (images.length) chunk({ images });
        const { prompt_tokens, completion_tokens, total_tokens } = usageOf(prompt, emittedFull, toolTokens, parsed.calls);
        res._log.usage = { in: prompt_tokens, out: completion_tokens, images: images.length };
        chunk({}, parsed.calls.length ? "tool_calls" : "stop");
        if (includeUsage) chunk({}, null, { prompt_tokens, completion_tokens, total_tokens });
        sseWrite(res, "[DONE]");
        res.end();
    } catch (e) {
        res._log.error = e.message;
        sseWrite(
            res,
            JSON.stringify({
                error: {
                    message: redactDiagnostic(e.message) ?? "upstream error",
                    type: "upstream_error",
                    code: e.code ?? null,
                },
            }),
        );
        sseWrite(res, "[DONE]");
        res.end();
    } finally {
        clearInterval(keepalive);
    }
}
