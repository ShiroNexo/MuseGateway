import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pool } from "../accounts/service.mjs";
import { bearer, sha } from "../api/auth.mjs";
import { httpError } from "../api/http.mjs";
import { toolCatalogFor } from "../api/tool-catalog.mjs";
import {
    buildPrompt,
    extractImageItems,
    isPrefix,
    normalizeMessages,
    sanitizeMessageText,
    toolsSignature,
} from "../api/openai.mjs";
import { PROJECT_ROOT } from "../config/paths.mjs";
import { DATA_DIR } from "../config/settings.mjs";

export const uidOf = (body) =>
    typeof body?.user === "string" && body.user.trim()
        ? body.user.trim().slice(0, 200)
        : null;

// Cache messages already sent to each Muse thread so follow-up turns
// can send only the newest messages. Persist the cache in data/thread-cache.json.
const THREAD_CACHE_FILE = process.env.MUSE_THREAD_CACHE_FILE
    ? resolve(PROJECT_ROOT, process.env.MUSE_THREAD_CACHE_FILE)
    : join(DATA_DIR, "thread-cache.json");
const THREAD_CACHE_MAX_ENTRIES = 200;
const THREAD_CACHE_MAX_BYTES = 300000;
export let threadCache = {};
try {
    const parsed = JSON.parse(await readFile(THREAD_CACHE_FILE, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        threadCache = parsed;
} catch {}
for (const e of Object.values(threadCache)) {
    if (Array.isArray(e?.messages))
        for (const m of e.messages)
            if (typeof m?.content === "string")
                m.content = sanitizeMessageText(m.content);
}
let threadCacheSaveTimer = null;
let threadCacheWrite = Promise.resolve();
export function flushThreadCache() {
    if (threadCacheSaveTimer) {
        clearTimeout(threadCacheSaveTimer);
        threadCacheSaveTimer = null;
    }
    const write = async () => {
        const entries = Object.entries(threadCache)
            .sort((a, b) => (b[1]?.updated ?? 0) - (a[1]?.updated ?? 0))
            .slice(0, THREAD_CACHE_MAX_ENTRIES);
        threadCache = Object.fromEntries(entries);
        const tmp = `${THREAD_CACHE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        try {
            await mkdir(dirname(THREAD_CACHE_FILE), { recursive: true });
            await writeFile(tmp, JSON.stringify(threadCache), { mode: 0o600 });
            await rename(tmp, THREAD_CACHE_FILE);
        } catch {}
    };
    threadCacheWrite = threadCacheWrite.then(write, write);
    return threadCacheWrite;
}
function saveThreadCacheSoon() {
    if (threadCacheSaveTimer) return;
    threadCacheSaveTimer = setTimeout(() => {
        threadCacheSaveTimer = null;
        flushThreadCache();
    }, 300);
}
const SESSION_USAGE_FILE = process.env.MUSE_SESSION_USAGE_FILE
    ? resolve(PROJECT_ROOT, process.env.MUSE_SESSION_USAGE_FILE)
    : join(DATA_DIR, "session-usage.json");
let sessionUsage = {};
try {
    const parsed = JSON.parse(await readFile(SESSION_USAGE_FILE, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        sessionUsage = parsed;
} catch {}
let sessionUsageTimer = null;
let sessionUsageWrite = Promise.resolve();
export function flushSessionUsage() {
    if (sessionUsageTimer) {
        clearTimeout(sessionUsageTimer);
        sessionUsageTimer = null;
    }
    const write = async () => {
        const tmp = `${SESSION_USAGE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        try {
            await mkdir(dirname(SESSION_USAGE_FILE), { recursive: true });
            await writeFile(tmp, JSON.stringify(sessionUsage));
            await rename(tmp, SESSION_USAGE_FILE);
        } catch {}
    };
    sessionUsageWrite = sessionUsageWrite.then(write, write);
    return sessionUsageWrite;
}
function saveSessionUsageSoon() {
    if (sessionUsageTimer) return;
    sessionUsageTimer = setTimeout(() => {
        sessionUsageTimer = null;
        flushSessionUsage();
    }, 300);
}
export function noteSessionUse(session_id, { native = false } = {}) {
    if (
        typeof session_id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            session_id,
        )
    )
        return;
    const now = Date.now();
    const prev = sessionUsage[session_id];
    const rec = prev ?? {
        first_used_ms: now,
        last_used_ms: 0,
        uses: 0,
        recent_uses: [],
        native: false,
        pinned: false,
    };
    rec.last_used_ms = now;
    rec.uses = (Number(rec.uses) || 0) + 1;
    rec.recent_uses = [
        ...(Array.isArray(rec.recent_uses) ? rec.recent_uses : []),
        now,
    ].slice(-50);
    rec.native = Boolean(rec.native || native);
    if (!rec.first_used_ms) rec.first_used_ms = now;
    sessionUsage[session_id] = rec;
    saveSessionUsageSoon();
}
export function buildSessionUsageSnapshot() {
    const snapshot = {};
    for (const [sid, entry] of Object.entries(threadCache)) {
        const ts = Number(entry?.updated) || 0;
        if (!ts) continue;
        snapshot[entry.upstreamSessionId ?? sid] = {
            first_used_ms: ts,
            last_used_ms: ts,
            uses: 1,
            recent_uses: [ts],
            native: !!entry.native,
            pinned: false,
        };
    }
    for (const [sid, entry] of Object.entries(sessionUsage)) snapshot[sid] = entry;
    return snapshot;
}
const responseStates = new Map();

export function getResponseState(id, identity) {
    const state = responseStates.get(id);
    return state?.key === identity.key && state.uid === identity.uid ? state : null;
}
const sessionLocks = new Map();
export function acquireSessionLock(key, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const prev = sessionLocks.get(key) ?? Promise.resolve();
    let releaseGate;
    const gate = new Promise((resolve) => {
        releaseGate = resolve;
    });
    const guard = prev.then(() => gate);
    sessionLocks.set(key, guard);
    guard.finally(() => {
        if (sessionLocks.get(key) === guard) sessionLocks.delete(key);
    });
    if (!signal) return prev.then(() => releaseGate);
    return new Promise((resolve, reject) => {
        const cancel = () => {
            releaseGate();
            reject(signal.reason);
        };
        signal.addEventListener("abort", cancel, { once: true });
        prev.then(() => {
            signal.removeEventListener("abort", cancel);
            resolve(releaseGate);
        });
    });
}
export function withSessionLock(key, fn, signal) {
    return acquireSessionLock(key, signal).then((release) =>
        Promise.resolve().then(fn).finally(release),
    );
}

// Send a delta when the cached history matches. Otherwise send the full prompt.
export function resolvePrompt(messages, tools, session_id, catalog = null, turnInstruction = "") {
    const norm = normalizeMessages(messages);
    const sig = toolsSignature(tools);
    const build = (
        prompt,
        mode,
        raw,
        { account = null, introducesCatalog = Boolean(tools) } = {},
    ) => {
        const ctx = {
            prompt,
            norm,
            sig,
            mode,
            account,
            catalog: tools ? catalog : null,
            toolTokens: introducesCatalog ? (catalog?.tokens ?? 0) : 0,
        };
        const images = extractImageItems(raw);
        if (images.length) {
            ctx.items = [{ type: "text", text: prompt }, ...images];
            ctx.images = images.length;
        }
        return ctx;
    };
    const cp = catalog?.path ?? null;
    const hp = catalog?.helperPath ?? "workspace/toolcall.js";
    if (!session_id)
        return build(
            buildPrompt(messages, tools, {
                catalogPath: cp,
                helperPath: hp,
                turnInstruction,
            }),
            "full",
            messages,
        );
    const curRaw = threadCache[session_id];
    const cur =
        curRaw &&
        Array.isArray(curRaw.messages) &&
        (!curRaw.account || pool.sessionAccountUsable(curRaw.account))
            ? curRaw
            : null;
    if (!cur)
        return build(
            buildPrompt(messages, tools, {
                catalogPath: cp,
                helperPath: hp,
                turnInstruction,
            }),
            "full-new",
            messages,
        );
    const toolHead = cur.toolsSig !== sig ? tools : null;
    if (isPrefix(cur.messages, norm) && norm.length > cur.messages.length) {
        const tail = norm.slice(cur.messages.length);
        return build(
            buildPrompt(tail, toolHead, {
                reminder: Boolean(tools) && !toolHead,
                catalogPath: cp,
                helperPath: hp,
                turnInstruction,
            }),
            `delta:${tail.length}`,
            messages.slice(cur.messages.length),
            { account: cur.account ?? null, introducesCatalog: Boolean(toolHead) },
        );
    }
    if (isPrefix(cur.messages, norm)) {
        const retryRaw =
            [...messages].reverse().find((m) => m?.role === "user") ??
            messages[messages.length - 1];
        const retryNorm =
            normalizeMessages([retryRaw])[0] ?? norm[norm.length - 1];
        return build(
            buildPrompt([retryNorm], toolHead, {
                reminder: Boolean(tools) && !toolHead,
                catalogPath: cp,
                helperPath: hp,
                turnInstruction,
            }),
            "delta:retry",
            [retryRaw],
            { account: cur.account ?? null, introducesCatalog: Boolean(toolHead) },
        );
    }
    return build(
        buildPrompt(messages, tools, {
            catalogPath: cp,
            helperPath: hp,
            turnInstruction,
        }),
        "full-reset",
        messages,
    );
}

// Save the snapshot after success, including the assistant reply returned to the client.
export function recordThreadTurn(session_id, ctx, echo, r, uid = null) {
    if (!session_id || !ctx?.norm) return;
    const upstreamSessionId = r?.session_id ?? ctx.upstreamSessionId ?? session_id;
    noteSessionUse(upstreamSessionId, { native: false });
    const prev = threadCache[session_id];
    if (prev?.account && r?.account && prev.account !== r.account) {
        delete threadCache[session_id];
    }
    const messages = [...ctx.norm, ...(echo ?? [])];
    const oversized = JSON.stringify(messages).length > THREAD_CACHE_MAX_BYTES;
    if (oversized && !ctx.alias) {
        if (prev) {
            delete threadCache[session_id];
            saveThreadCacheSoon();
        }
        return;
    }
    threadCache[session_id] = {
        uid: uid ?? null,
        account: r?.account ?? prev?.account ?? null,
        toolsSig: ctx.sig ?? null,
        upstreamSessionId,
        ...(ctx.alias && {
            alias: ctx.alias,
            accountId: r?.accountId ?? pool.accounts.find((a) => a.label === r?.account)?.id ?? null,
            truncated: oversized || Boolean(prev?.truncated),
        }),
        messages: oversized ? [] : messages,
        updated: Date.now(),
    };
    saveThreadCacheSoon();
}

export function saveResponseState(
    id,
    ctx,
    echo,
    session_id,
    calls = [],
    baseCallNames,
    identity,
) {
    if (!ctx?.norm) return;
    const messages = [...ctx.norm, ...(echo ?? [])];
    if (JSON.stringify(messages).length > THREAD_CACHE_MAX_BYTES) return;
    const call_names = { ...(baseCallNames ?? {}) };
    for (const c of calls ?? []) call_names[c.id] = c.name;
    responseStates.delete(id);
    responseStates.set(id, {
        messages,
        session_id: session_id ?? null,
        call_names,
        key: identity.key,
        uid: identity.uid,
        updated: Date.now(),
    });
    if (responseStates.size > 300)
        responseStates.delete(responseStates.keys().next().value);
}

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function explicitSessionId(req, body) {
    for (const v of [
        req.headers["x-muse-session"],
        req.headers["x-muse-thread"],
        body?.session,
        body?.session_id,
    ]) {
        if (typeof v === "string" && UUID_RE.test(v.trim())) return v.trim();
    }
    return undefined;
}

const envSessionId = () => {
    const env =
        typeof process.env.MUSE_SESSION_ID === "string"
            ? process.env.MUSE_SESSION_ID.trim()
            : "";
    return UUID_RE.test(env) ? env : undefined;
};

// Find a previous thread whose history prefixes the current messages.
function findThreadByHistory(norm, uid) {
    let best = null;
    for (const [sid, e] of Object.entries(threadCache)) {
        if (e?.alias || e?.native || !Array.isArray(e?.messages) || !e.messages.length) continue;
        if ((e.uid ?? null) !== (uid ?? null)) continue;
        if (!isPrefix(e.messages, norm)) continue;
        if (!best || e.messages.length > best.len ||
            (e.messages.length === best.len && (e.updated ?? 0) > best.updated))
            best = { sid, len: e.messages.length, updated: e.updated ?? 0 };
    }
    return best?.sid;
}
function findNativeThreadMatching(norm, uid, matches) {
    let best = null;
    for (const [sid, e] of Object.entries(threadCache)) {
        if (!e?.native) continue;
        if (matches(e, sid)) continue;
        if (!Array.isArray(e.messages) || !e.messages.length) continue;
        if ((e.uid ?? null) !== (uid ?? null)) continue;
        if (e.account && !pool.sessionAccountUsable(e.account)) continue;
        if (!isPrefix(e.messages, norm)) continue;
        if (
            !best ||
            e.messages.length > best.len ||
            (e.messages.length === best.len && (e.updated ?? 0) > best.updated)
        )
            best = {
                sid,
                len: e.messages.length,
                updated: e.updated ?? 0,
                account: e.account ?? null,
                remote: e.remote,
            };
    }
    return best;
}
export function findNativeThread(norm, uid, remote) {
    return findNativeThreadMatching(norm, uid, (e) => e.remote !== remote);
}
export function findNativeProjectThread(norm, uid, slug) {
    const base = `workspace/projects/${slug}`;
    return findNativeThreadMatching(
        norm,
        uid,
        (e, sid) => e.remote !== base && e.remote !== `${base}/${sid}`,
    );
}
export function recordNativeTurn(session_id, norm, echo, r, uid, remote) {
    if (!session_id || !Array.isArray(norm)) return;
    noteSessionUse(session_id, { native: true });
    const prev = threadCache[session_id];
    const messages = [...norm, ...(echo ?? [])];
    if (JSON.stringify(messages).length > THREAD_CACHE_MAX_BYTES) {
        if (prev) {
            delete threadCache[session_id];
            saveThreadCacheSoon();
        }
        return;
    }
    threadCache[session_id] = {
        uid: uid ?? null,
        account: r?.account ?? prev?.account ?? null,
        native: true,
        remote,
        toolsSig: null,
        messages,
        updated: Date.now(),
    };
    saveThreadCacheSoon();
}

// Keep the local lookup key separate from the random UUID sent to Muse.
export function aliasKey(req, alias) {
    if (typeof alias !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(alias))
        throw httpError(400, "Invalid session_alias", "invalid_alias");
    const identity = req.remoteSharedKey ? ["remote", bearer(req), alias] : [bearer(req), alias];
    return "alias:" + sha(JSON.stringify(identity)).toString("hex");
}

// Session order: named thread, explicit ID, history and UID, environment, new UUID.
export function pickSession(req, body, norm) {
    if (body?.session_alias !== undefined) {
        if (body.session != null || body.session_id != null || req.headers["x-muse-session"] || req.headers["x-muse-thread"])
            throw httpError(400, "Choose session_alias or a session ID", "conflicting_session");
        return aliasKey(req, body.session_alias);
    }
    if (req.remotePolicy) return randomUUID();
    const ex = explicitSessionId(req, body);
    if (ex) return ex;
    const uid = uidOf(body);
    return findThreadByHistory(norm, uid) ?? envSessionId() ?? randomUUID();
}
export async function prepareRegularPrompt(messages, tools, logicalSession, turnInstruction, alias) {
    const cached = threadCache[logicalSession];
    if (logicalSession.startsWith("alias:")) {
        alias ??= cached?.alias;
        if (!alias) throw httpError(404, "Thread expired", "thread_not_found");
        if (cached?.accountId) {
            const account = pool.accounts.find((a) => a.id === cached.accountId);
            if (!account?.enabled || !pool.sessionAccountUsable(account.label))
                throw httpError(503, "Named thread account unavailable", "no_account");
            cached.account = account.label;
        }
        if (cached?.messages?.length && !isPrefix(cached.messages, normalizeMessages(messages)))
            messages = [...cached.messages, ...messages];
    }
    let upstreamSessionId = cached?.upstreamSessionId ?? (alias ? randomUUID() : logicalSession);
    const build = (cacheKey) => resolvePrompt(
        messages, tools, cacheKey, toolCatalogFor(tools, upstreamSessionId), turnInstruction,
    );
    let ctx = build(logicalSession);
    const delta = ctx.mode.startsWith("delta:") && ctx.account;
    let needsReplay = Boolean(cached && !cached.native && ctx.mode === "full-new");
    if (delta) {
        try {
            needsReplay = !(await pool.sessionExists(upstreamSessionId, ctx.account));
        } catch (error) {
            throw httpError(502, "Could not check the existing Muse session", error.code ?? "session_check_failed");
        }
    }
    if (needsReplay) {
        if (cached.truncated) throw httpError(409, "Thread expired and local history is incomplete", "thread_expired");
        upstreamSessionId = randomUUID();
        ctx = build(upstreamSessionId);
        ctx.mode = "full-replay";
    }
    return { ...ctx, upstreamSessionId, alias, requiredAccountId: cached?.accountId };
}
// For endpoints without messages, use the explicit session ID, the environment default, or a new thread.
export function sessionIdOf(req, body) {
    if (req.remotePolicy) return randomUUID();
    return explicitSessionId(req, body) ?? envSessionId() ?? randomUUID();
}
