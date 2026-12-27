import { pool } from "../accounts/service.mjs";
import { aliasKey, threadCache } from "../sessions/state.mjs";
import { redactDiagnostic } from "../diagnostics.mjs";
import { sendError, sendJson } from "./http.mjs";

export function listThreads(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const data = Object.entries(threadCache)
        .filter(([key, entry]) => entry?.alias && key === aliasKey(req, entry.alias))
        .map(([, entry]) => ({ alias: entry.alias, updated_at_ms: entry.updated }))
        .sort((a, b) => b.updated_at_ms - a.updated_at_ms);
    return sendJson(res, 200, { object: "list", data });
}

function messageOf(event, session) {
    const p = event?.payload ?? event;
    if (!p || (p.session_id ?? event.session_id ?? session) !== session) return null;
    const name = event.event_name ?? event.event;
    const role = p.role ?? event.role ?? (name === "message.user" ? "user" :
        name === "message.assistant" ? "assistant" : null);
    if (!["user", "assistant", "muse"].includes(role)) return null;
    const content = p.content ?? p.display_text ?? p.text ?? event.content;
    const text = Array.isArray(content)
        ? content.map((part) => typeof part === "string" ? part :
            part?.type === "text" ? part.text : "").join("")
        : content;
    if (typeof text !== "string" || !text) return null;
    return {
        role: role === "muse" ? "assistant" : role,
        content: redactDiagnostic(text),
        message_id: p.message_id ?? event.message_id ?? null,
        timestamp_ms: p.ts_ms ?? event.ts_ms ?? null,
    };
}

export async function threadHistory(req, res, url, { alias, session }) {
    res.setHeader("Cache-Control", "no-store");
    const limit = Number(url.searchParams.get("limit") ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        return sendError(res, 400, "limit must be an integer from 1 to 100");
    let account;
    if (alias !== undefined) {
        const entry = threadCache[aliasKey(req, alias)];
        if (!entry?.account || entry.alias !== alias)
            return sendError(res, 404, "Unknown thread");
        session = entry.upstreamSessionId;
        account = pool.accounts.find((a) => a.enabled &&
            (entry.accountId ? a.id === entry.accountId : a.label === entry.account));
    } else {
        // Only the authenticated admin route accepts raw Muse IDs.
        const key = url.searchParams.get("account");
        account = key
            ? pool.accounts.find((a) => a.enabled && (a.id === key || a.label === key))
            : pool.accounts.find((a) => a.enabled && a.connected) ?? pool.accounts.find((a) => a.enabled);
    }
    if (!account) return sendError(res, 404, "Thread account unavailable");
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(session))
        return sendError(res, 400, "Invalid session ID");
    const ac = new AbortController();
    res.once("close", () => { if (!res.writableEnded) ac.abort(); });
    try {
        const client = await account.connect();
        const history = await client.history({
            session_id: session, limit, transcript_mode: "messages", max_bytes: 4194304,
        }, { signal: ac.signal, timeoutMs: 15000, maxBytes: 4194304 });
        const events = history?.chat_events ?? history?.events;
        if (!Array.isArray(events) || (history.session_id && history.session_id !== session))
            return sendError(res, 502, "Unexpected Muse history response");
        const data = events.map((event) => messageOf(event, session)).filter(Boolean).slice(-limit);
        return sendJson(res, 200, { object: "thread.history", alias, session_id: alias ? undefined : session, data });
    } catch (error) {
        if (ac.signal.aborted) return;
        if (error.status === 404) return sendError(res, 404, "Thread not found on Muse");
        return sendError(res, 502, "Could not read Muse history", "upstream_error", error.code ?? null);
    }
}
