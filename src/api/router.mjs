import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pool } from "../accounts/service.mjs";
import { handleAdmin } from "./admin-routes.mjs";
import { authorized } from "./auth.mjs";
import { handleChatTask } from "./chat-tasks.mjs";
import { listThreads, threadHistory } from "./threads.mjs";
import { handleChat } from "./chat.mjs";
import { handleAudioSpeech, handleAudioVoices } from "./audio.mjs";
import { sendJson, sendError, readJson } from "./http.mjs";
import {
    imageTasks,
    pruneImageTasks,
    handleImages,
} from "./image-routes.mjs";
import {
    videoTasks,
    pruneVideoTasks,
    handleVideos,
    handleVideoContent,
} from "./video-routes.mjs";
import { MEDIA_DIR, MEDIA_TYPES } from "./media.mjs";
import { STARTED, baseRequestLog, recordRequestLog, shouldLogRequest } from "./request-log.mjs";
import { handleResponses } from "./responses.mjs";
import { handleWebSearch } from "./tools.mjs";
import { PUBLIC_DIR, MODELS } from "../config/settings.mjs";
import { isSandboxModel, handleSandboxChat } from "../sandbox/chat.mjs";

async function sendStatic(res, file, type, headers = {}) {
    try {
        const buf = await readFile(join(PUBLIC_DIR, file));
        res.writeHead(200, {
            "Content-Type": type,
            "Content-Length": buf.length,
            "Cache-Control": "no-cache",
            ...headers,
        });
        res.end(buf);
    } catch {
        sendError(res, 404, "Dashboard asset not found");
    }
}

export async function handleRequest(req, res, remotePolicy) {
    const started = Date.now();
    res._started = started;
    let url;
    try {
        url = new URL(req.url, "http://localhost");
    } catch {
        return sendError(res, 400, "Invalid request URL");
    }
    const path = url.pathname;
    if (remotePolicy) {
        if (!remotePolicy.admit(req, res, url)) return;
        req.remotePolicy = remotePolicy;
    } else {
        res.setHeader?.("Access-Control-Allow-Origin", "*");
    }
    if (path.startsWith("/admin/") && !["GET", "OPTIONS"].includes(req.method)) {
        res.once("finish", () => console.info(JSON.stringify({
            event: "admin_request", method: req.method, area: path.split("/")[2]?.match(/^(accounts|sandbox|spaces|reconnect)$/)?.[0] ?? "other",
            status: res.statusCode, ip: req.socket.remoteAddress,
        })));
    }
    res.on("finish", () => {
        // Collect usage for non-read-only /v1 requests.
        if (!shouldLogRequest(req, path) || res._log?.skipLog) return;
        const usage = res._log?.usage ?? {};
        recordRequestLog({
            ...baseRequestLog(req, path, started),
            ms: Date.now() - started,
            first_ms: res._log?.first_ms ?? null,
            first_payload: res._log?.first_payload ?? null,
            upstream_first_ms: res._log?.upstream_first_ms ?? null,
            status: res.statusCode,
            model: res._log?.model ?? null,
            account: res._log?.account ?? null,
            session: res._log?.session ?? null,
            upstream_session: res._log?.upstream_session ?? null,
            uid: res._log?.uid ?? null,
            cache: res._log?.cache ?? null,
            stream: res._log?.stream ?? null,
            finish_reason: res._log?.finish_reason ?? null,
            tool: res._log?.tool ?? null,
            tool_calls: res._log?.tool_calls ?? 0,
            tools_count: res._log?.tools_count ?? 0,
            tools_tokens: res._log?.tools_tokens ?? 0,
            tools_file: res._log?.tools_file ?? null,
            sandbox: res._log?.sandbox ?? null,
            resolution: res._log?.resolution ?? null,
            error: res._log?.error ?? null,
            usage: {
                in: usage.in ?? 0,
                out: usage.out ?? 0,
                images: usage.images ?? 0,
            },
        });
    });

    try {
        if (req.method === "OPTIONS") {
            res.writeHead(204, {
                "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
                "Access-Control-Allow-Headers": "Authorization,Content-Type",
            });
            return res.end();
        }
        if (req.method === "GET" && path === "/") {
            res.writeHead(302, { Location: "/dashboard" });
            return res.end();
        }
        if (
            req.method === "GET" &&
            (path === "/dashboard" || path === "/dashboard/")
        )
            return sendStatic(
                res,
                "dashboard.html",
                "text/html; charset=utf-8",
                {
                    "Content-Security-Policy":
                        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
                    "X-Content-Type-Options": "nosniff",
                    "Referrer-Policy": "no-referrer",
                    "X-Frame-Options": "DENY",
                },
            );
        const dashAsset = path.match(
            /^\/dashboard\/([A-Za-z0-9_-]+\.(?:js|css))$/,
        );
        if (req.method === "GET" && dashAsset) {
            const file = dashAsset[1];
            return sendStatic(
                res,
                join("dashboard", file),
                file.endsWith(".css")
                    ? "text/css; charset=utf-8"
                    : "text/javascript; charset=utf-8",
            );
        }
        if (req.method === "GET" && (path === "/favicon.svg" || path === "/favicon.ico")) {
            const type = path.endsWith(".svg") ? "image/svg+xml" : "image/x-icon";
            return sendStatic(res, path.slice(1), type, { "Cache-Control": "public, max-age=86400" });
        }
        if (req.method === "GET" && path === "/healthz")
            return sendJson(res, 200, {
                ok: true,
                service: "muse-gateway",
                uptime_s: Math.floor((Date.now() - STARTED) / 1000),
            });
        if (req.method === "GET" && path === "/readyz") {
            const st = pool.status();
            const connected = st.some((a) => a.connected);
            return sendJson(res, connected ? 200 : 503, {
                ok: connected,
                accounts: st.length,
                connected: st.filter((a) => a.connected).length,
            });
        }
        if (path.startsWith("/admin/")) return await handleAdmin(req, res, url);
        if (req.method === "GET" && path.startsWith("/v1/media/")) {
            const name = path.slice("/v1/media/".length);
            if (
                !/^[A-Za-z0-9_.-]+$/.test(name) ||
                name.includes("..") ||
                !Object.hasOwn(MEDIA_TYPES, name.split(".").pop().toLowerCase())
            )
                return sendError(res, 404, "Unknown media");
            try {
                const buf = await readFile(join(MEDIA_DIR, name));
                res.writeHead(200, {
                    "Content-Type":
                        MEDIA_TYPES[name.split(".").pop().toLowerCase()],
                    "Content-Length": buf.length,
                    "Cache-Control": remotePolicy ? "private, no-store" : "public, max-age=86400",
                    "Content-Security-Policy": "sandbox; default-src 'none'",
                    "X-Content-Type-Options": "nosniff",
                });
                return res.end(buf);
            } catch {
                return sendError(res, 404, "Unknown media");
            }
        }
        if (!path.startsWith("/v1/"))
            return sendError(res, 404, `Unknown route: ${req.method} ${path}`);
        if (!remotePolicy && !authorized(req))
            return sendError(
                res,
                401,
                "Invalid API key",
                "authentication_error",
            );

        if (req.method === "GET" && path === "/v1/threads")
            return listThreads(req, res);
        const history = path.match(/^\/v1\/threads\/([^/]+)\/history$/);
        if (req.method === "GET" && history)
            return await threadHistory(req, res, url, { alias: history[1] });
        const taskId = path.match(/^\/v1\/chat\/tasks\/([^/]+)$/);
        if (taskId && (req.method === "GET" || req.method === "DELETE"))
            return handleChatTask(req, res, taskId[1]);

        if (req.method === "GET" && path === "/v1/models")
            return sendJson(res, 200, {
                object: "list",
                data: MODELS.map((id) => ({
                    id,
                    object: "model",
                    created: 0,
                    owned_by: "muse",
                })),
            });

        if (req.method === "POST" && path === "/v1/tools/web-search")
            return await handleWebSearch(req, res);
        if (req.method === "POST" && path === "/v1/audio/speech") {
            const body = await readJson(req, res);
            if (!body) return;
            return await handleAudioSpeech(req, res, body);
        }
        if (req.method === "GET" && path === "/v1/audio/voices")
            return await handleAudioVoices(req, res, url);

        if (req.method === "POST" && path === "/v1/chat/completions") {
            const body = await readJson(req, res);
            if (!body) return;
            if (remotePolicy && isSandboxModel(body.model))
                return sendError(res, 403, "Sandbox models are local only");
            if (isSandboxModel(body.model) && (body.async === true || body.session_alias !== undefined))
                return sendError(res, 400, "Sandbox chat does not support async or session_alias");
            if (isSandboxModel(body.model))
                return await handleSandboxChat(req, res, body);
            return await handleChat(req, res, body);
        }
        if (req.method === "POST" && path === "/v1/responses") {
            const body = await readJson(req, res);
            if (!body) return;
            if (isSandboxModel(body.model))
                return sendError(
                    res,
                    400,
                    "sandbox models are supported via /v1/chat/completions only",
                    "invalid_request_error",
                    "sandbox_model_unsupported",
                );
            return await handleResponses(req, res, body);
        }
        if (req.method === "POST" && path === "/v1/images/generations") {
            const body = await readJson(req, res);
            if (!body) return;
            if (remotePolicy && body.async === true)
                return sendError(res, 400, "Remote image generation requires synchronous mode");
            return await handleImages(req, res, body);
        }
        if (
            req.method === "GET" &&
            path.startsWith("/v1/images/generations/")
        ) {
            pruneImageTasks();
            const task = imageTasks.get(
                path.slice("/v1/images/generations/".length),
            );
            return task
                ? sendJson(res, 200, task)
                : sendError(res, 404, "Unknown image task");
        }
        if (req.method === "POST" && path === "/v1/videos") {
            const body = await readJson(req, res);
            if (!body) return;
            if (remotePolicy && body.async === true)
                return sendError(res, 400, "Remote video generation requires synchronous mode");
            return await handleVideos(req, res, body);
        }
        if (
            req.method === "GET" &&
            path.startsWith("/v1/videos/") &&
            path.endsWith("/content")
        ) {
            pruneVideoTasks();
            const id = path.slice("/v1/videos/".length, -"/content".length);
            return await handleVideoContent(req, res, id);
        }
        if (
            req.method === "GET" &&
            path.startsWith("/v1/videos/")
        ) {
            pruneVideoTasks();
            const task = videoTasks.get(path.slice("/v1/videos/".length));
            return task
                ? sendJson(res, 200, task)
                : sendError(res, 404, "Unknown video task");
        }
        if (path === "/v1/images/edits")
            return sendError(
                res,
                501,
                "Not supported: image edits (reference image attachments) are not implemented in this gateway",
                "not_implemented_error",
                "not_supported",
            );
        return sendError(res, 404, `Unknown route: ${req.method} ${path}`);
    } catch (e) {
        if (!res.headersSent)
            sendError(
                res,
                e.status ?? 500,
                e.message ?? "internal error",
                e.status >= 400 && e.status < 500 ? "invalid_request_error" : "server_error",
                e.code ?? null,
            );
        else res.end();
    }
}
