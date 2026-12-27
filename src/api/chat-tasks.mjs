import { redactDiagnostic } from "../diagnostics.mjs";
import { requestOwner } from "./auth.mjs";
import { sendError, sendJson, upstreamStatus } from "./http.mjs";
import { rid } from "./ids.mjs";
import { baseRequestLog, recordRequestLog } from "./request-log.mjs";

const tasks = new Map();
const MAX_TASKS = 100;
const MAX_ACTIVE = 8;
const TTL = 30 * 60_000;

export function cancelChatTasks() {
    for (const entry of tasks.values()) entry.controller?.abort();
}

function expireTask(id) {
    tasks.delete(id);
}

export function enqueueChat(req, res, metadata, run) {
    const entries = [...tasks.values()];
    if (entries.filter((entry) => entry.controller).length >= MAX_ACTIVE)
        return sendError(res, 429, "Chat queue is full", "rate_limit_error", "queue_full");
    if (tasks.size >= MAX_TASKS) {
        const oldest = entries.find((entry) => !entry.controller);
        clearTimeout(oldest.expiry);
        tasks.delete(oldest.task.id);
    }
    const task = {
        id: rid("chattask_"), object: "chat.task", status: "queued",
        created: Math.floor(Date.now() / 1000), result: null, error: null,
    };
    const controller = new AbortController();
    const entry = { owner: requestOwner(req), task, controller };
    tasks.set(task.id, entry);
    const log = { ...baseRequestLog(req, "/v1/chat/completions", res._started), ...metadata };
    res._log = { skipLog: true };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Access-Control-Expose-Headers", "Location");
    res.setHeader("Location", "/v1/chat/tasks/" + task.id);
    sendJson(res, 202, task);
    // The submission socket ends immediately. Only explicit cancellation stops this turn.
    void (async () => {
        try {
            const result = await run(controller.signal, log, () => { task.status = "running"; });
            controller.signal.throwIfAborted();
            task.result = result;
            task.status = "succeeded";
        } catch (error) {
            const cancelled = controller.signal.aborted;
            task.status = cancelled ? "cancelled" : "failed";
            task.error = {
                message: cancelled ? "Chat cancelled" : redactDiagnostic(error.message ?? "Chat failed"),
                code: cancelled ? "aborted" : error.code ?? "chat_failed",
            };
            log.status = cancelled ? 499 : error.status ?? upstreamStatus(error);
            log.error = task.error.message;
        } finally {
            entry.controller = null;
            entry.expiry = setTimeout(expireTask, TTL, task.id);
            entry.expiry.unref();
            log.ms = Date.now() - log.ts;
            recordRequestLog(log);
        }
    })();
}

export function handleChatTask(req, res, id) {
    res.setHeader("Cache-Control", "no-store");
    const entry = tasks.get(id);
    if (!entry || entry.owner !== requestOwner(req)) return sendError(res, 404, "Unknown chat task");
    if (req.method === "DELETE" && entry.controller) {
        entry.task.status = "cancelling";
        entry.controller.abort();
    }
    return sendJson(res, 200, entry.task);
}
