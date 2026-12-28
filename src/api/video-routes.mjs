import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { redactDiagnostic } from "../diagnostics.mjs";
import { pool } from "../accounts/service.mjs";
import { sendJson, sendError, upstreamStatus } from "./http.mjs";
import { rid } from "./ids.mjs";
import { MEDIA_DIR, MEDIA_TYPES, mediaUrl, saveReplyVideos } from "./media.mjs";
import { est } from "./openai-format.mjs";
import { baseRequestLog, recordRequestLog } from "./request-log.mjs";
import { uidOf, noteSessionUse, sessionIdOf } from "../sessions/state.mjs";

export const videoTasks = new Map();
const videoTaskFiles = new Map();
const VIDEO_TASK_TTL_MS = 30 * 60 * 1000;
const VIDEO_TASK_MAX = 100;
const VIDEO_TIMEOUT_MS = 180000;

export function pruneVideoTasks() {
    const now = Date.now();
    for (const [id, t] of videoTasks) {
        if (
            t.status !== "queued" &&
            t.status !== "running" &&
            now - t.created * 1000 > VIDEO_TASK_TTL_MS
        ) {
            videoTasks.delete(id);
            videoTaskFiles.delete(id);
        }
    }
    while (videoTasks.size > VIDEO_TASK_MAX) {
        const oldest = [...videoTasks.entries()]
            .filter(([, t]) => t.status !== "queued" && t.status !== "running")
            .sort((a, b) => a[1].created - b[1].created)[0];
        if (!oldest) break;
        videoTasks.delete(oldest[0]);
        videoTaskFiles.delete(oldest[0]);
    }
}

export function buildVideoPrompt({ prompt, seconds, size } = {}) {
    let out = `Generate a video: ${prompt}.`;
    if (seconds != null) out += ` Duration: ${seconds} seconds.`;
    if (size) out += ` Target size/aspect ratio: ${size}.`;
    return out;
}

export function extractVideoFromHistory(history) {
    const events = history?.result?.chat_events ?? history?.chat_events ?? [];
    let resource = null;
    let lastText = "";
    for (const event of events) {
        const payload = event?.payload ?? event ?? {};
        const eventName = event?.event_name ?? "";
        if (
            (eventName === "delta.presentation" ||
                eventName === "delta.presentation_update" ||
                payload.kind === "video") &&
            (payload.kind === "video" || Array.isArray(payload.data?.videos))
        ) {
            const videos = Array.isArray(payload.data?.videos)
                ? payload.data.videos
                : [];
            for (const video of videos) {
                const rawPath = typeof video?.path === "string" ? video.path : "";
                const path = rawPath.replace(/^sandbox:\/\//, "");
                if (!path) continue;
                const mime = video.mime ?? video.mime_type ?? "video/mp4";
                resource = {
                    kind: "video",
                    label: video.label ?? payload.display_text ?? "",
                    mime_type: mime,
                    metadata: JSON.stringify({
                        path,
                        duration_ms: video.duration_ms ?? null,
                        byte_len: video.byte_len ?? null,
                        width: video.width ?? null,
                        height: video.height ?? null,
                        mime_type: mime,
                    }),
                };
            }
        }
        const role = payload.role ?? event?.role;
        const content = payload.content ?? event?.content ?? event?.display_text;
        if (
            (role === "assistant" || eventName === "message.assistant") &&
            typeof content === "string" &&
            content.trim()
        )
            lastText = content.trim();
    }
    return { resource, lastText };
}

function abortError(signal) {
    const reason = signal?.reason;
    if (reason instanceof Error) return reason;
    return Object.assign(Error("request aborted"), { name: "AbortError" });
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError(signal));
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortError(signal));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

async function historyAndList(accountLabel, chatId) {
    const acct = pool.accounts.find(
        (entry) => entry.enabled && entry.label === accountLabel,
    );
    if (!acct)
        throw Object.assign(Error("Video account is no longer enabled"), {
            status: 502,
            code: "account_unavailable",
        });
    return acct.exclusive(async () => {
        const client = await acct.connect();
        const history = await client.call(
            "GET",
            `/chats/history?chat_id=${encodeURIComponent(chatId)}&limit=100`,
            undefined,
            { timeoutMs: 30000 },
        );
        const list = await client.call("GET", "/chats/list", undefined, {
            timeoutMs: 30000,
        });
        return { history, list };
    });
}

async function waitForVideoResource(
    accountLabel,
    chatId,
    { signal, timeoutMs = VIDEO_TIMEOUT_MS } = {},
) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    let lastText = "";
    for (;;) {
        if (signal?.aborted) throw abortError(signal);
        try {
            const { history, list } = await historyAndList(accountLabel, chatId);
            const found = extractVideoFromHistory(history);
            if (found.lastText) lastText = found.lastText;
            if (found.resource) return found.resource;
            const chat = (list?.result?.chats ?? []).find(
                (entry) => entry.chat_id === chatId,
            );
            const status = chat?.status;
            if (status === "completed" || status === "failed" || status === "cancelled") {
                const suffix = lastText || chat?.snippet
                    ? `: ${String(lastText || chat.snippet).slice(0, 300)}`
                    : "";
                throw Object.assign(
                    Error(
                        status === "completed"
                            ? `Muse did not produce a video${suffix}`
                            : `Muse video generation ${status}${suffix}`,
                    ),
                    { status: 502, code: "generation_failed" },
                );
            }
        } catch (error) {
            if (error.code === "generation_failed") throw error;
            if (error.code === "account_unavailable") throw error;
            lastError = error;
        }
        if (Date.now() > deadline) {
            throw Object.assign(
                Error(
                    `Muse video generation timed out${lastError ? `: ${lastError.message}` : ""}`,
                ),
                { status: 504, code: "generation_timeout" },
            );
        }
        await sleep(2000, signal);
    }
}

export async function generateVideos({
    prompt,
    n = 1,
    seconds,
    size,
    format,
    signal,
    log,
    session_id,
}) {
    const entries = [];
    const videoPrompt = buildVideoPrompt({ prompt, seconds, size });
    let rounds = 0;
    while (entries.length < n && rounds < Math.min(4, n + 1)) {
        rounds++;
        const r = await pool.chat({ prompt: videoPrompt, signal, session_id });
        if (log) log.account = r.account;
        let saved = await saveReplyVideos(r, {
            limit: n - entries.length,
            persist: format !== "b64_json",
        });
        if (!saved.length) {
            if (!r.session_id)
                throw Object.assign(
                    Error("Muse did not return a chat id for video generation"),
                    { status: 502, code: "generation_failed" },
                );
            const resource = await waitForVideoResource(r.account, r.session_id, {
                signal,
            });
            saved = await saveReplyVideos(
                { account: r.account, resources: [resource] },
                {
                    limit: n - entries.length,
                    persist: format !== "b64_json",
                },
            );
        }
        entries.push(...saved);
        // One video per turn is the normal case; stop retrying a refusal.
        if (!saved.length) break;
    }
    if (!entries.length)
        throw Object.assign(Error("Muse did not produce a video"), {
            status: 502,
            code: "generation_failed",
        });
    if (session_id) noteSessionUse(session_id, { native: false });
    return entries.slice(0, n).map((entry) => ({
        ...entry,
        revised_prompt: videoPrompt,
    }));
}

export async function handleVideos(req, res, body) {
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return sendError(res, 400, "prompt is required");
    if (prompt.length > 4000)
        return sendError(res, 400, "prompt must be at most 4000 characters");
    let seconds = null;
    if (body.seconds !== undefined && body.seconds !== null && body.seconds !== "") {
        const num = Number(body.seconds);
        if (!Number.isFinite(num) || num < 1 || num > 30)
            return sendError(res, 400, "seconds must be between 1 and 30");
        seconds = Math.round(num * 10) / 10;
    }
    let size = null;
    if (body.size !== undefined && body.size !== null && String(body.size).trim()) {
        size = String(body.size).trim();
        if (!/^[A-Za-z0-9:.x× -]{1,40}$/.test(size))
            return sendError(res, 400, "size is invalid");
    }
    const n = Math.max(1, Math.min(4, Math.trunc(Number(body.n)) || 1));
    const format = body.response_format === "b64_json" ? "b64_json" : "url";
    const model =
        typeof body.model === "string" && body.model ? body.model : "muse-video";
    const session_id = sessionIdOf(req, body);
    res._log = {
        model,
        uid: uidOf(body),
        session: session_id ?? null,
        usage: { in: est(prompt), out: 0, videos: 0 },
    };
    const ac = new AbortController();
    res.on("close", () => {
        if (!res.writableEnded) ac.abort();
    });
    const toData = (entries) =>
        entries.map((e) => ({
            ...(format === "b64_json"
                ? { b64_json: e.buf.toString("base64") }
                : { url: mediaUrl(req, e.name) }),
            mime_type: e.mime,
            duration_ms: e.duration_ms,
            byte_len: e.byte_len,
            revised_prompt: e.revised_prompt,
        }));
    const created = Math.floor(Date.now() / 1000);
    if (body.async === true) {
        pruneVideoTasks();
        const task = {
            id: rid("vidtask_"),
            object: "video.task",
            model,
            prompt,
            seconds,
            size,
            status: "queued",
            created,
            result: null,
            error: null,
        };
        videoTasks.set(task.id, task);
        res._log.skipLog = true;
        const logBase = {
            ...baseRequestLog(req, "/v1/videos", res._started),
            model,
            session: session_id ?? null,
            uid: uidOf(body),
            usage: { in: est(prompt), out: 0, videos: 0 },
        };
        (async () => {
            task.status = "running";
            try {
                const entries = await generateVideos({
                    prompt,
                    n,
                    seconds,
                    size,
                    format,
                    signal: ac.signal,
                    log: res._log,
                    session_id,
                });
                res._log.usage.videos = entries.length;
                if (entries[0]?.name) videoTaskFiles.set(task.id, entries[0].name);
                task.result = { created, data: toData(entries) };
                task.status = "succeeded";
            } catch (e) {
                task.error = {
                    code: e.code ?? "generation_failed",
                    message: redactDiagnostic(e.message),
                };
                task.status = "failed";
            }
            recordRequestLog({
                ...logBase,
                ms: Date.now() - res._started,
                status: task.status === "failed" ? upstreamStatus(task.error) : 200,
                account: res._log.account ?? null,
                error: task.error?.message ?? null,
                usage: {
                    in: logBase.usage.in,
                    out: 0,
                    videos: task.result?.data?.length ?? 0,
                },
            });
        })();
        return sendJson(res, 200, task);
    }
    try {
        const entries = await generateVideos({
            prompt,
            n,
            seconds,
            size,
            format,
            signal: ac.signal,
            log: res._log,
            session_id,
        });
        res._log.usage.videos = entries.length;
        return sendJson(res, 200, { created, data: toData(entries) });
    } catch (e) {
        res._log.error = e.message;
        return sendError(
            res,
            upstreamStatus(e),
            e.message ?? "upstream error",
            "upstream_error",
            e.code ?? null,
        );
    }
}

export async function handleVideoContent(req, res, id) {
    pruneVideoTasks();
    const task = videoTasks.get(id);
    if (!task) return sendError(res, 404, "Unknown video task");
    if (task.status !== "succeeded")
        return sendError(res, 409, "Video is not ready yet", "video_not_ready");
    const name = videoTaskFiles.get(id) ?? task.result?.data?.[0]?.url?.split("/").pop();
    if (!name || !/^[A-Za-z0-9_.-]+$/.test(name) || name.includes(".."))
        return sendError(res, 404, "Video file is unavailable");
    const ext = name.split(".").pop().toLowerCase();
    if (!Object.hasOwn(MEDIA_TYPES, ext))
        return sendError(res, 404, "Video file is unavailable");
    try {
        const buf = await readFile(join(MEDIA_DIR, name));
        res.writeHead(200, {
            "Content-Type": MEDIA_TYPES[ext],
            "Content-Length": buf.length,
            "Cache-Control": "no-store",
        });
        return res.end(buf);
    } catch {
        return sendError(res, 404, "Video file is unavailable");
    }
}
