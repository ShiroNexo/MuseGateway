import { sendJson, readJson, sendError } from "./http.mjs";
import { webSearch } from "../spaces/actions.mjs";

export async function handleWebSearch(req, res) {
    const body = await readJson(req, res);
    if (!body) return;
    if (req.remotePolicy && [body.slug, body.space, body.action, body.account, body.include_raw, body.raw].some((value) => value !== undefined))
        return sendError(res, 403, "Remote search uses the configured Space without raw output");
    const result = await webSearch({
        allowProvision: !req.remotePolicy,
        query: body.query,
        slug: body.slug ?? body.space,
        action: body.action,
        account: body.account,
        vertical: body.vertical ?? body.tool,
        options: body.options,
        limit: body.limit,
        includeRaw: body.include_raw === true || body.raw === true,
    });
    return sendJson(res, 200, result);
}
