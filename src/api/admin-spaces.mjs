import { readJson, sendError, sendJson } from "./http.mjs";
import {
    actionError,
    invokeSpaceAction,
    listSpaceActions,
} from "../spaces/actions.mjs";

export async function handleAdminSpaces(req, res, url) {
    if (url.pathname !== "/admin/spaces/actions")
        return sendError(res, 404, "Unknown spaces route");
    if (req.method === "GET") {
        try {
            const result = await listSpaceActions({
                slug: url.searchParams.get("slug"),
                action: url.searchParams.get("action"),
                account: url.searchParams.get("account"),
                limit: url.searchParams.get("limit"),
            });
            return sendJson(res, 200, {
                ok: true,
                status: result.status,
                account: result.account,
                invocations: result.invocations,
            });
        } catch (error) {
            return sendError(
                res,
                error.status ?? 502,
                error.message ?? "Could not load Space action history",
                "upstream_error",
                error.code ?? null,
            );
        }
    }
    if (req.method === "POST") {
        const body = await readJson(req, res);
        if (!body) return;
        try {
            const result = await invokeSpaceAction({
                slug: body.slug,
                action: body.action,
                args: body.args ?? {},
                account: body.account,
                timeoutMs: body.timeout_ms,
            });
            if (result.status < 200 || result.status >= 300) {
                const error = actionError(result.body, result.status);
                return sendError(
                    res,
                    result.status === 404 ? 502 : Math.max(400, result.status),
                    error.message,
                    "upstream_error",
                    error.code,
                );
            }
            return sendJson(res, 200, {
                ok: true,
                status: result.status,
                account: result.account,
                slug: result.slug,
                action: result.action,
                response: result.body,
            });
        } catch (error) {
            return sendError(
                res,
                error.status ?? 502,
                error.message ?? "Space action failed",
                "upstream_error",
                error.code ?? null,
            );
        }
    }
    return sendError(res, 405, "Method not allowed");
}
