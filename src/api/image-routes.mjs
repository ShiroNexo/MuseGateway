import { redactDiagnostic } from "../diagnostics.mjs";
import { pool } from "../accounts/service.mjs";
import { sendJson, sendError, upstreamStatus } from "./http.mjs";
import { rid } from "./ids.mjs";
import { parseResolution, targetDimensions } from "./images.mjs";
import { mediaUrl, saveReplyImages } from "./media.mjs";
import { est } from "./openai-format.mjs";
import { baseRequestLog, recordRequestLog } from "./request-log.mjs";
import { uidOf, noteSessionUse, sessionIdOf } from "../sessions/state.mjs";

export const imageTasks = new Map();
const IMAGE_TASK_TTL_MS = 30 * 60 * 1000;
const IMAGE_TASK_MAX = 100;
export function pruneImageTasks() {
    const now = Date.now();
    for (const [id, t] of imageTasks) {
        if (
            t.status !== "queued" &&
            t.status !== "running" &&
            now - t.created * 1000 > IMAGE_TASK_TTL_MS
        )
            imageTasks.delete(id);
    }
    while (imageTasks.size > IMAGE_TASK_MAX) {
        const oldest = [...imageTasks.entries()]
            .filter(([, t]) => t.status !== "queued" && t.status !== "running")
            .sort((a, b) => a[1].created - b[1].created)[0];
        if (!oldest) break;
        imageTasks.delete(oldest[0]);
    }
}

async function generateImages({
    prompt,
    n = 1,
    size,
    resolution,
    format,
    signal,
    log,
    session_id,
    reference,
}) {
    const entries = [];
    const dims = resolution ? targetDimensions(size, resolution) : null;
    const task = reference
        ? `Edit the attached image and return the edited image. Apply these changes: ${prompt}`
        : `Generate an image: ${prompt}`;
    const imgPrompt = `${task}.${size ? ` Target aspect ratio: ${size}.` : ""}${resolution ? ` Target resolution: ${resolution} (${dims.width}x${dims.height}).` : ""}`;
    const items = reference ? [{ type: "text", text: imgPrompt }, reference] : undefined;
    let rounds = 0;
    const maxRounds = reference ? 1 : Math.min(8, n + 1);
    while (entries.length < n && rounds < maxRounds) {
        rounds++;
        const r = await pool.chat({ prompt: imgPrompt, items, signal, session_id });
        if (log) log.account = r.account;
        const images = await saveReplyImages(r, dims, {
            limit: n - entries.length,
            persist: format !== "b64_json",
        });
        entries.push(...images);
    }
    if (!entries.length)
        throw Object.assign(Error("Muse did not produce an image"), {
            status: 502,
            code: "generation_failed",
        });
    if (session_id) noteSessionUse(session_id, { native: false });
    return entries.slice(0, n).map((entry) => ({
        ...entry,
        revised_prompt: imgPrompt,
    }));
}

export async function handleImages(req, res, body, { reference } = {}) {
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return sendError(res, 400, "prompt is required");
    let resolution;
    try {
        resolution = parseResolution(body.resolution);
        if (resolution) targetDimensions(body.size, resolution);
    } catch (e) {
        return sendError(res, e.status ?? 400, e.message);
    }
    const n = Math.max(1, Math.min(8, Math.trunc(Number(body.n)) || 1));
    const format = body.response_format === "b64_json" ? "b64_json" : "url";
    const model =
        typeof body.model === "string" && body.model
            ? body.model
            : "muse-image";
    const session_id = sessionIdOf(req, body);
    res._log = {
        model,
        uid: uidOf(body),
        session: session_id ?? null,
        resolution: resolution ?? null,
        usage: { in: est(prompt), out: 0, images: 0 },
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
            ...(e.width != null ? { width: e.width } : {}),
            ...(e.height != null ? { height: e.height } : {}),
            mime_type: e.mime,
            revised_prompt: e.revised_prompt,
        }));
    const created = Math.floor(Date.now() / 1000);
    if (body.async === true) {
        pruneImageTasks();
        const task = {
            id: rid("imgtask_"),
            object: "image.task",
            model,
            prompt,
            status: "queued",
            created,
            result: null,
            error: null,
        };
        imageTasks.set(task.id, task);
        res._log.skipLog = true;
        const logBase = {
            ...baseRequestLog(req, "/v1/images/generations", res._started),
            model,
            session: session_id ?? null,
            resolution: resolution ?? null,
            uid: uidOf(body),
            usage: { in: est(prompt), out: 0, images: 0 },
        };
        (async () => {
            task.status = "running";
            try {
                const entries = await generateImages({
                    prompt,
                    n,
                    size: body.size,
                    resolution,
                    format,
                    signal: ac.signal,
                    log: res._log,
                    session_id,
                });
                res._log.usage.images = entries.length;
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
                    images: task.result?.data?.length ?? 0,
                },
            });
        })();
        return sendJson(res, 200, task);
    }
    try {
        const entries = await generateImages({
            prompt,
            n,
            size: body.size,
            resolution,
            format,
            signal: ac.signal,
            log: res._log,
            session_id,
            reference,
        });
        res._log.usage.images = entries.length;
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
