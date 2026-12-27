import { sha } from "./auth.mjs";
import { est } from "./openai-format.mjs";

export function toolCatalogFor(tools, session_id = null) {
    if (!Array.isArray(tools) || !tools.length) return null;
    const defs = tools.map((t) => ({
        name: t.function?.name ?? t.name,
        description: t.function?.description ?? t.description,
        parameters: t.function?.parameters ?? t.parameters,
    }));
    const json = JSON.stringify(defs);
    const hash = sha(json).toString("hex").slice(0, 16);
    const sid = String(session_id ?? "").trim();
    const scope =
        /^[A-Za-z0-9_-]+$/.test(sid) && !sid.startsWith(".")
            ? `workspace/.muse-meta/sessions/${sid}`
            : "workspace/.muse-meta";
    return {
        count: defs.length,
        path: `${scope}/tools-${hash}.json`,
        helperPath: `${scope}/toolcall.js`,
        outPath: `${scope}/.muse-tool-call.json`,
        json,
        bytes: json.length,
        tokens: est(json),
    };
}
