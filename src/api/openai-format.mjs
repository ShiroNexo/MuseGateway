import { extractToolCalls, toolCallText } from "./openai.mjs";
import { validateToolCalls } from "./tool-policy.mjs";
import { parseOutputJson, validateOutputJson } from "./output-format.mjs";

const est = (s) => Math.ceil(String(s ?? "").length / 4);
function toolCallDelta(index, c) {
    return {
        index,
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.arguments },
    };
}
const stripToolNoise = (s) =>
    String(s ?? "")
        .replace(
            /<\/?(?:atem:[^>\s]+|invoke|function_calls|parameter)[^>]*>/gi,
            "",
        )
        .trim();
function parseToolReply(r, policy, { textIsJson = false, allowBareJson = true } = {}) {
    const { tools } = policy;
    if (!tools) return { text: r.text ?? "", calls: [], source: null };
    const allowed = new Set(
        tools
            .map((t) => t?.function?.name ?? t?.name)
            .filter((s) => typeof s === "string" && s),
    );
    const raw = r.text ?? "";
    const fromText = textIsJson ? { text: raw, calls: [] } : extractToolCalls(raw, { allowBareJson });
    const fromFile = r.toolOutput ? extractToolCalls(r.toolOutput) : null;
    const textCalls = fromText.calls.filter((c) => allowed.has(c.name));
    const fileCalls = (fromFile?.calls ?? []).filter((c) =>
        allowed.has(c.name),
    );
    validateToolCalls(policy, fileCalls.length ? fileCalls : textCalls);
    const dropped = [
        ...new Set(
            [...(fromFile?.calls ?? []), ...fromText.calls]
                .filter((c) => !allowed.has(c.name))
                .map((c) => c.name),
        ),
    ];
    if (!fileCalls.length) {
        let text = textCalls.length
            ? stripToolNoise(fromText.text)
            : fromText.text;
        if (!textCalls.length && !String(text ?? "").trim() && dropped.length)
            text = `Tool call skipped: unavailable tool(s): ${dropped.join(", ")}.`;
        return {
            text: text ?? "",
            calls: textCalls,
            source: textCalls.length ? "text" : null,
        };
    }
    let text = stripToolNoise(fromText.text ?? "");
    const mark = text.indexOf("<tool_call>");
    if (mark >= 0) text = text.slice(0, mark).trimEnd();
    return { text, calls: fileCalls, source: "file" };
}
export function parseModelReply(r, policy, format) {
    if (!format) return parseToolReply(r, policy);
    const candidate = parseOutputJson(r.text);
    const parsed = parseToolReply(r, policy, { textIsJson: candidate !== null, allowBareJson: false });
    if (parsed.calls.length) return { ...parsed, text: "" };
    return { ...parsed, text: validateOutputJson(candidate ?? parseOutputJson(parsed.text), format) };
}

function usageOf(input, output, extraInput = 0, calls = []) {
    const pt = est(input) + Math.max(0, Number(extraInput) || 0),
        ct = est(output) + calls.reduce((sum, call) => sum + est(call.name) + est(call.arguments), 0);
    return {
        prompt_tokens: pt,
        completion_tokens: ct,
        total_tokens: pt + ct,
        input_tokens: pt,
        output_tokens: ct,
    };
}

function responsesMessages(body, knownCallNames = {}) {
    const callNames = new Map(Object.entries(knownCallNames ?? {}));
    if (Array.isArray(body.input)) {
        for (const it of body.input) {
            if (it?.type !== "function_call" || !it.name) continue;
            const id = it.call_id ?? it.id;
            if (id) callNames.set(String(id), String(it.name));
        }
    }
    const out = [];
    const push = (role, content, name) =>
        out.push({ role, content, ...(name ? { name } : {}) });
    if (typeof body.input === "string") push("user", body.input);
    else if (Array.isArray(body.input)) {
        for (const it of body.input) {
            if (typeof it === "string") push("user", it);
            else if (it?.type === "function_call_output")
                push(
                    "tool",
                    typeof it.output === "string"
                        ? it.output
                        : JSON.stringify(it.output),
                    it.name ??
                        (it.call_id
                            ? callNames.get(String(it.call_id))
                            : null) ??
                        it.call_id,
                );
            else if (it?.type === "function_call")
                push("assistant", toolCallText(it));
            else if (it?.role) push(it.role, it.content);
            else if (it?.type === "message")
                push(it.role ?? "user", it.content);
        }
    }
    const hasInput = out.length > 0;
    if (typeof body.instructions === "string" && body.instructions.trim())
        out.unshift({ role: "system", content: body.instructions });
    return { messages: out, callNames, hasInput };
}
function responseUsage(prompt, output, extraInput = 0, calls = []) {
    const u = usageOf(prompt, output, extraInput, calls);
    return {
        input_tokens: u.input_tokens,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: u.output_tokens,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: u.input_tokens + u.output_tokens,
    };
}
function responseObject({
    id,
    createdAt,
    model,
    body,
    status,
    output = [],
    text,
    prompt,
    toolTokens = 0,
}) {
    return {
        id,
        object: "response",
        created_at: createdAt,
        status,
        error: null,
        incomplete_details: null,
        instructions: body.instructions ?? null,
        model,
        output,
        output_text: text ?? "",
        parallel_tool_calls: body.parallel_tool_calls !== false,
        previous_response_id: body.previous_response_id ?? null,
        reasoning: { effort: null, summary: null },
        store: false,
        temperature: 1,
        text: { format: body.text?.format ?? { type: "text" } },
        tool_choice: body.tool_choice ?? "auto",
        tools: body.tools ?? [],
        top_p: 1,
        truncation: "disabled",
        usage:
            status === "completed"
                ? responseUsage(
                      prompt,
                      text ?? "",
                      toolTokens,
                      output.filter((item) => item.type === "function_call"),
                  )
                : null,
        metadata: body.metadata ?? {},
        user: body.user ?? null,
    };
}

export { est, usageOf, responseUsage, responseObject, responsesMessages, toolCallDelta };

export function chatEcho(text, calls) {
    if (calls?.length)
        return [
            {
                role: "assistant",
                content: text ?? "",
                tool_calls: calls.map((c) => ({
                    name: c.name,
                    arguments: c.arguments,
                })),
            },
        ];
    return [{ role: "assistant", content: text ?? "" }];
}
