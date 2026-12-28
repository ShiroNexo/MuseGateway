import {
    clearProxyConfig,
    deleteProxyConfig,
    proxyStatus,
    selectProxyConfig,
    setProxyConfig,
    testProxyConnection,
    validateProxyUri,
} from "../net/proxy.mjs";
import { readJson, sendError, sendJson } from "./http.mjs";
import { pool } from "../accounts/service.mjs";

function sendProxyStatus(res, status) {
    const { changed, ...view } = status;
    if (changed) pool.closeAll();
    return sendJson(res, 200, { object: "outbound_proxy", ...view });
}

export async function handleAdminProxy(req, res, path) {
    if (req.method === "GET" && path === "/admin/proxy") {
        try {
            return sendJson(res, 200, {
                object: "outbound_proxy",
                ...(await proxyStatus()),
            });
        } catch (error) {
            return sendError(
                res,
                500,
                error.message ?? "Could not read proxy status",
                "proxy_status_error",
            );
        }
    }
    if (req.method === "POST" && path === "/admin/proxy") {
        const body = await readJson(req, res);
        if (!body) return;
        try {
            validateProxyUri(body.uri);
        } catch (error) {
            return sendError(
                res,
                400,
                error.message ?? "Invalid proxy URI",
                "invalid_proxy_uri",
            );
        }
        try {
            return sendProxyStatus(res, await setProxyConfig(body.uri, { activate: body.activate !== false }));
        } catch (error) {
            return sendError(
                res,
                error.status ?? 502,
                error.message ?? "Could not connect proxy",
                "proxy_connect_error",
            );
        }
    }
    if (req.method === "POST" && path === "/admin/proxy/disconnect") {
        try {
            return sendProxyStatus(res, await clearProxyConfig());
        } catch (error) {
            return sendError(
                res,
                error.status ?? 500,
                error.message ?? "Could not disconnect proxy",
                "proxy_disconnect_error",
            );
        }
    }
    if (req.method === "POST" && path === "/admin/proxy/select") {
        const body = await readJson(req, res);
        if (!body) return;
        if (body.id !== null && (typeof body.id !== "string" || !body.id))
            return sendError(res, 400, "Choose a proxy ID or null for Direct", "invalid_proxy_id");
        try {
            return sendProxyStatus(res, await selectProxyConfig(body.id));
        } catch (error) {
            return sendError(res, error.status ?? 502, error.message, "proxy_connect_error");
        }
    }
    const saved = /^\/admin\/proxy\/([a-f0-9]{32}|legacy)$/.exec(path);
    if (req.method === "DELETE" && saved) {
        try {
            return sendProxyStatus(res, await deleteProxyConfig(saved[1]));
        } catch (error) {
            return sendError(res, error.status ?? 500, error.message, "proxy_delete_error");
        }
    }
    if (req.method === "POST" && path === "/admin/proxy/test") {
        try {
            return sendJson(res, 200, await testProxyConnection());
        } catch (error) {
            return sendError(
                res,
                error.status ?? 502,
                error.message ?? "Proxy connection test failed",
                "proxy_test_error",
            );
        }
    }
    return sendError(res, 404, "Unknown proxy route");
}
