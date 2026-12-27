import { redactDiagnostic } from "../diagnostics.mjs";

export function upstreamStatus(error) {
    if (error.code === "chat_timeout") return 504;
    if (error.code === "aborted") return 499;
    if (error.code === "no_account") return 503;
    return 502;
}

function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
}
const sendError = (
    res,
    status,
    message,
    type = "invalid_request_error",
    code = null,
) => sendJson(res, status, { error: { message: redactDiagnostic(message), type, param: null, code } });

function readBody(req, limit = 8 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let n = 0;
        let settled = false;
        const tooLarge = () =>
            Object.assign(Error("request body too large"), { status: 413 });
        const fail = (err) => {
            if (settled) return;
            settled = true;
            chunks.length = 0;
            req.resume();
            reject(err);
        };
        const cl = Number(req.headers["content-length"]);
        if (Number.isFinite(cl) && cl > limit) return fail(tooLarge());
        req.on("data", (c) => {
            if (settled) return;
            n += c.length;
            if (n > limit) return fail(tooLarge());
            chunks.push(c);
        });
        req.on("end", () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks).toString("utf8"));
        });
        req.on("error", (e) => {
            if (settled) return;
            settled = true;
            reject(e);
        });
    });
}
async function readJson(req, res) {
    let text;
    try {
        text = await readBody(req);
    } catch (e) {
        sendError(res, e.status ?? 400, e.message);
        return null;
    }
    try {
        const v = JSON.parse(text || "{}");
        if (!v || typeof v !== "object" || Array.isArray(v))
            throw Error("body must be a JSON object");
        if (req.remotePolicy && (v.session != null || v.session_id != null ||
            req.headers["x-muse-session"] !== undefined || req.headers["x-muse-thread"] !== undefined))
            throw Error("Remote clients must use session_alias or previous_response_id for continuation");
        return v;
    } catch (e) {
        sendError(res, 400, `Invalid JSON body: ${e.message}`);
        return null;
    }
}

function sseWrite(res, data) {
    if (!res.writableEnded) res.write(`data: ${data}\n\n`);
}

export { sendJson, sendError, readJson, sseWrite };

export const httpError = (status, message, code = null) =>
    Object.assign(Error(message), { status, code });

export function markStreamPayload(res, kind) {
    if (res.writableEnded || res.destroyed || res._log.first_ms != null) return;
    res._log.first_ms = Date.now() - res._started;
    res._log.first_payload = kind;
}

export function markUpstreamText(res, text) {
    if (text && res._log.upstream_first_ms == null)
        res._log.upstream_first_ms = Date.now() - res._started;
}

export function undeliveredText(fullText, sentText) {
    return typeof fullText === "string" && fullText.startsWith(sentText)
        ? fullText.slice(sentText.length)
        : "";
}
