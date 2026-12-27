// OpenAI-compatible prompt building and tool-call parsing (pure functions, no I/O).
import { randomBytes } from "node:crypto";

const rid = (p) => `${p}${randomBytes(12).toString("hex")}`;

function canonicalArgs(raw) {
    if (typeof raw === "string") {
        const t = raw.trim();
        if (!t) return "{}";
        try {
            return JSON.stringify(JSON.parse(t));
        } catch {
            return t;
        }
    }
    try {
        return JSON.stringify(raw ?? {});
    } catch {
        return "{}";
    }
}

export function contentToText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .map((p) =>
                typeof p === "string"
                    ? p
                    : p?.type === "text" ||
                        p?.type === "input_text" ||
                        p?.type === "output_text"
                      ? String(p.text ?? "")
                      : "",
            )
            .filter(Boolean)
            .join("\n");
    }
    return content == null ? "" : String(content);
}

export function toolCallText(tc) {
    const fn = tc?.function ?? tc ?? {};
    const name = fn.name ?? "";
    const raw = fn.arguments ?? tc?.arguments ?? "{}";
    const args =
        typeof raw === "string"
            ? raw.trim() === ""
                ? "{}"
                : /^\s*[[{]/.test(raw)
                  ? raw
                  : JSON.stringify(raw)
            : JSON.stringify(raw ?? {});
    return `<tool_call>{"name":${JSON.stringify(name)},"arguments":${args}}</tool_call>`;
}

const STREAM_SPECIAL_TAG =
    /^<\/?(?:tool_call|atem:[^>\s/]+|invoke|function_calls|parameter)(?:\s[^>]*)?>/i;
const STREAM_TOOL_CLOSE =
    /<\/(?:tool_call|atem:[^>\s]+|invoke|function_calls|parameter)>/i;
const STREAM_PREFIXES = [
    "<tool_call",
    "</tool_call",
    "<atem:",
    "</atem:",
    "<invoke",
    "</invoke",
    "<function_calls",
    "</function_calls",
    "<parameter",
    "</parameter",
];
const MAX_TAG_BUFFER = 512;
const isSpecialTagPrefix = (text) => {
    const lower = text.toLowerCase();
    return STREAM_PREFIXES.some(
        (p) => p.startsWith(lower) || lower.startsWith(p),
    );
};
export function createStreamTextFilter() {
    let buf = "";
    let inTool = false;
    return {
        feed(text) {
            buf += String(text ?? "");
            let out = "";
            while (buf.length) {
                if (inTool) {
                    const m = STREAM_TOOL_CLOSE.exec(buf);
                    if (!m) break;
                    buf = buf.slice(m.index + m[0].length);
                    inTool = false;
                    continue;
                }
                const lt = buf.indexOf("<");
                if (lt < 0) {
                    out += buf;
                    buf = "";
                    break;
                }
                if (lt > 0) {
                    out += buf.slice(0, lt);
                    buf = buf.slice(lt);
                    continue;
                }
                const m = STREAM_SPECIAL_TAG.exec(buf);
                if (m) {
                    const tag = m[0];
                    buf = buf.slice(tag.length);
                    if (/^<tool_call(?:\s|>)/i.test(tag)) inTool = true;
                    continue;
                }
                const lower = buf.toLowerCase();
                if (
                    !buf.includes(">") &&
                    buf.length < MAX_TAG_BUFFER &&
                    isSpecialTagPrefix(lower)
                )
                    break;
                out += "<";
                buf = buf.slice(1);
            }
            return out;
        },
        finish() {
            if (inTool) {
                buf = "";
                inTool = false;
                return "";
            }
            const rest = isSpecialTagPrefix(buf) ? "" : buf;
            buf = "";
            return rest;
        },
    };
}

export function sanitizeMessageText(text) {
    const lines = String(text ?? "")
        .split(/\r?\n/)
        .filter(
            (line) =>
                !/^ERROR: Cannot read ".*" \(this model does not support image input\)\.?$/.test(
                    line.trim(),
                ),
        );
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    return lines.join("\n");
}

// Convert image parts from OpenAI Chat and Responses input into Muse items.
export function extractImageItems(messages) {
    const items = [];
    let n = 0;
    for (const m of messages ?? []) {
        const content = m?.content;
        if (!Array.isArray(content)) continue;
        for (const part of content) {
            if (!part || typeof part !== "object") continue;
            let url = null,
                mime = null,
                b64 = null;
            if (part.type === "image_url") {
                const iu = part.image_url;
                url = typeof iu === "string" ? iu : iu?.url;
            } else if (part.type === "input_image") {
                url =
                    typeof part.image_url === "string"
                        ? part.image_url
                        : (part.image_url?.url ?? part.url);
            } else if (part.type === "image") {
                b64 = part.data_base64 ?? part.data ?? part.base64;
                mime = part.mime_type ?? part.mimeType;
            }
            if (url) {
                const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
                if (!m || !m[2]) continue;
                mime = m[1] || "image/png";
                b64 = m[3];
            }
            if (!b64) continue;
            b64 = String(b64).replace(/\s+/g, "");
            mime = mime || "image/png";
            if (!String(mime).startsWith("image/")) continue;
            n++;
            const ext =
                String(mime)
                    .split("/")[1]
                    ?.replace(/[^a-z0-9]/gi, "") || "png";
            items.push({
                type: "image",
                mime_type: mime,
                data_base64: b64,
                filename:
                    typeof part.filename === "string" && part.filename
                        ? part.filename
                        : `image_${n}.${ext === "jpeg" ? "jpg" : ext}`,
            });
        }
    }
    return items;
}

export function normalizeMessages(messages) {
    return (messages ?? []).map((m) => ({
        role: m?.role ?? "user",
        content: sanitizeMessageText(contentToText(m?.content)),
        ...(m?.name ? { name: String(m.name) } : {}),
        ...(m?.tool_call_id ? { tool_call_id: String(m.tool_call_id) } : {}),
        ...(Array.isArray(m?.tool_calls) && m.tool_calls.length
            ? {
                  tool_calls: m.tool_calls.map((tc) => ({
                      name: tc?.function?.name ?? tc?.name ?? "",
                      arguments: canonicalArgs(
                          tc?.function?.arguments ?? tc?.arguments,
                      ),
                  })),
              }
            : {}),
    }));
}

export function isPrefix(prev, curr) {
    if (!Array.isArray(prev) || prev.length > curr.length) return false;
    for (let i = 0; i < prev.length; i++)
        if (JSON.stringify(prev[i]) !== JSON.stringify(curr[i])) return false;
    return true;
}

export function toolsSignature(tools) {
    if (!Array.isArray(tools) || !tools.length) return "";
    return JSON.stringify(
        tools.map((t) => ({
            name: t.function?.name ?? t.name,
            description: t.function?.description ?? t.description,
            parameters: t.function?.parameters ?? t.parameters,
        })),
    );
}

const toolReminder = (helperPath = "workspace/toolcall.js") => {
    const helper = String(helperPath ?? "workspace/toolcall.js").replace(
        /^~\/+/,
        "",
    );
    return `Tool-call reminder: this is an API tool-routing turn, not a Muse workspace task. Do NOT use your built-in sandbox, file, shell, browser, or agent tools, and do not read, edit, search, or run anything in your workspace. The available client tools and rules are the same as earlier: to call a client tool, run node ~/${helper} with the JSON payload on stdin and reply ONLY with its stdout. Never handwrite <tool_call> tags, perform the action yourself, or invent tool results. If no client tool is needed, answer normally.`;
};
export const TOOL_REMINDER = toolReminder();

export function buildPrompt(
    messages,
    tools,
    {
        reminder = false,
        turnInstruction = "",
        catalogPath = null,
        helperPath = "workspace/toolcall.js",
    } = {},
) {
    const helper = String(helperPath ?? "workspace/toolcall.js").replace(
        /^~\/+/,
        "",
    );
    const sys = [];
    const lines = [];
    for (const m of messages ?? []) {
        const text = contentToText(m?.content);
        if (m?.role === "system" || m?.role === "developer") sys.push(text);
        else if (m?.role === "assistant")
            lines.push(
                `Assistant: ${text}${Array.isArray(m?.tool_calls) && m.tool_calls.length ? `\n${m.tool_calls.map(toolCallText).join("\n")}` : ""}`,
            );
        else if (m?.role === "tool")
            lines.push(
                `Tool result (${m.name ?? m.tool_call_id ?? "tool"}): ${text}`,
            );
        else lines.push({ plainUser: true, text });
    }
    if (Array.isArray(tools) && tools.length) {
        const defs = tools.map((t) => ({
            name: t.function?.name ?? t.name,
            description: t.function?.description ?? t.description,
            parameters: t.function?.parameters ?? t.parameters,
        }));
        sys.push(
            `IMPORTANT: This is an API tool-routing turn for an external client, not a Muse workspace task. You have NO sandbox work to do. Do NOT use any built-in sandbox, file, shell, browser, or agent tools, and do not inspect, edit, search, or execute anything in your workspace. Available client tools (${defs.length}): their full definitions are inline below. Do NOT read any files to discover them${catalogPath ? ` (catalog copy at ~/${catalogPath})` : ""}.\n${JSON.stringify(defs)}\nTo emit a client tool call, your ONLY allowed terminal command is:\nnode ~/${helper} <<'TOOLCALL'\n{"name":"<tool_name>","arguments":{...}}\nTOOLCALL\nThe helper prints the complete tool-call format itself (you do not format it). Reply with ONLY the helper's stdout - no prose, no fences, no extra text. If you perform the task yourself in your sandbox, use a built-in tool, or answer without calling a client tool when one is needed, the request fails. After a tool call, wait for the next message containing the Tool result. If no client tool is needed, answer normally.\nExample: to call the echo client tool, run node ~/${helper} <<'TOOLCALL'\n{"name":"echo","arguments":{"text":"ping"}}\nTOOLCALL\nand reply only with its stdout.`,
        );
    } else if (reminder) {
        sys.push(toolReminder(helperPath));
    }
    if (turnInstruction) sys.push(turnInstruction);
    const plainHead = (Array.isArray(tools) && tools.length) || reminder;
    // Send tool instructions as plain text because Muse rejects tool-call markup inside the system wrapper.
    const head = sys.length
        ? plainHead
            ? `${sys.join("\n\n")}\n\n`
            : `<system_instructions>\n${sys.join("\n\n")}\n</system_instructions>\n\n`
        : "";
    // Send a single user message as plain text for a clean display in Muse.
    // Keep role labels for multi-message transcripts.
    const plain = lines.length === 1 && typeof lines[0] === "object";
    const body = plain
        ? lines[0].text
        : lines
              .map((l) => (typeof l === "string" ? l : `User: ${l.text}`))
              .join("\n\n");
    return `${head}${body}`;
}

function parseCall(v) {
    try {
        const o = typeof v === "string" ? JSON.parse(v) : v;
        if (!o || typeof o !== "object") return null;
        const fn =
            o.function && typeof o.function === "object" ? o.function : o;
        const name =
            typeof fn.name === "string"
                ? fn.name
                : typeof o.tool === "string"
                  ? o.tool
                  : null;
        if (!name) return null;
        const args =
            fn.arguments ??
            fn.parameters ??
            fn.args ??
            o.args ??
            o.arguments ??
            {};
        let argumentsText;
        if (typeof args === "string") {
            const t = args.trim();
            if (!t) argumentsText = "{}";
            else {
                const parsed = JSON.parse(t);
                if (parsed === null || typeof parsed !== "object") return null;
                argumentsText = JSON.stringify(parsed);
            }
        } else {
            if (args === null || typeof args !== "object") return null;
            argumentsText = JSON.stringify(args);
        }
        return {
            id: rid("call_"),
            name,
            arguments: argumentsText,
        };
    } catch {
        return null;
    }
}

// Extract tool calls from <tool_call>{...}</tool_call> blocks, CALL name({...}), or a bare JSON call.
export function extractToolCalls(text, { allowBareJson = true } = {}) {
    const src = String(text ?? "");
    const calls = [];
    let matched = false;
    let cleaned = src.replace(
        /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g,
        (_, raw) => {
            matched = true;
            const c = parseCall(raw);
            if (c) calls.push(c);
            return "";
        },
    );
    cleaned = cleaned.replace(
        /\bCALL\s+([A-Za-z_][\w.-]*)\s*\(\s*(\{[\s\S]*?\})\s*\)/g,
        (m, name, args) => {
            const c = parseCall({ name, arguments: args });
            if (!c) return m;
            calls.push(c);
            return "";
        },
    );
    cleaned = cleaned.replace(
        /<tool_call>\s*(\{[\s\S]*?\})\s*<\/[^>]*>/g,
        (_, raw) => {
            matched = true;
            const c = parseCall(raw);
            if (!c) return "";
            calls.push(c);
            return "";
        },
    );
    if (allowBareJson && !calls.length) {
        const t = src.trim();
        const body = t.startsWith("```")
            ? t.replace(/^```[a-z]*\s*|\s*```$/g, "")
            : t;
        if (body.startsWith("{") || body.startsWith("[")) {
            try {
                const v = JSON.parse(body);
                for (const c of Array.isArray(v) ? v : [v]) {
                    const call = parseCall(c);
                    if (call) calls.push(call);
                }
                if (calls.length) cleaned = "";
            } catch {}
        }
    }
    return { text: calls.length || matched ? cleaned.trim() : src, calls };
}
