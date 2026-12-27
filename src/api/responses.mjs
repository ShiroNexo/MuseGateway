import { redactDiagnostic } from "../diagnostics.mjs";
import { pool } from "../accounts/service.mjs";
import { upstreamStatus, markStreamPayload, markUpstreamText, undeliveredText, sendJson, sendError } from "./http.mjs";
import { rid } from "./ids.mjs";
import { requestOwner } from "./auth.mjs";
import {
    responseUsage,
    responseObject,
    responsesMessages,
    parseModelReply,
} from "./openai-format.mjs";
import { normalizeMessages } from "./openai.mjs";
import { prepareToolPolicy } from "./tool-policy.mjs";
import { prepareOutputFormat, turnInstructions } from "./output-format.mjs";
import { MODELS } from "../config/settings.mjs";
import {
    uidOf,
    getResponseState,
    withSessionLock,
    prepareRegularPrompt,
    recordThreadTurn,
    saveResponseState,
    explicitSessionId,
    pickSession,
} from "../sessions/state.mjs";

function responsesEcho(text, calls) {
    const out = [];
    if (text || !calls?.length)
        out.push({ role: "assistant", content: text ?? "" });
    for (const c of calls ?? [])
        out.push({
            role: "assistant",
            content: `<tool_call>{"name":${JSON.stringify(c.name)},"arguments":${c.arguments ?? "{}"}}</tool_call>`,
        });
    return out;
}

export async function handleResponses(req, res, body) {
    const uid = uidOf(body);
    const identity = { key: requestOwner(req), uid };
    const previousId = body.previous_response_id;
    if (previousId != null && (typeof previousId !== "string" || !previousId.trim()))
        return sendError(res, 400, "previous_response_id must be a non-empty string", "invalid_request_error", "invalid_previous_response_id");
    const prevState = previousId ? getResponseState(previousId, identity) : null;
    if (previousId && !prevState)
        return sendError(res, 404, "Previous response was not found", "invalid_request_error", "previous_response_not_found");
    const inputState = responsesMessages(body, prevState?.call_names);
    let messages = inputState.messages;
    if (!inputState.hasInput)
        return sendError(
            res,
            400,
            "input is required (string or array of messages)",
        );
    const baseCallNames = Object.fromEntries(inputState.callNames);
    if (prevState) {
        const prevSys = prevState.messages.filter(
            (m) => m.role === "system" || m.role === "developer",
        );
        const fresh = messages.filter(
            (m) =>
                !(
                    (m.role === "system" || m.role === "developer") &&
                    prevSys.some((p) => p.content === m.content)
                ),
        );
        messages = [...prevState.messages, ...fresh];
    }
    const policy = prepareToolPolicy(body);
    const { tools } = policy;
    const format = prepareOutputFormat(body.text?.format, "text.format");
    const instructions = turnInstructions(policy, format);
    if (body.session_alias !== undefined && previousId)
        return sendError(res, 400, "Choose session_alias or previous_response_id");
    const session_id =
        (!req.remotePolicy && body.session_alias === undefined ? explicitSessionId(req, body) : undefined) ??
        prevState?.session_id ??
        pickSession(req, body, body.session_alias === undefined ? normalizeMessages(messages) : null);
    return withSessionLock(session_id, async () => {
        if (res.destroyed || res.writableEnded) return;
        const ctx = await prepareRegularPrompt(messages, tools, session_id, instructions, body.session_alias);
        if (res.destroyed || res.writableEnded) return;
        const prompt = ctx.prompt;
        const model =
            typeof body.model === "string" && body.model
                ? body.model
                : MODELS[0];
        const id = rid("resp_"),
            createdAt = Math.floor(Date.now() / 1000);
        const base = responseObject({
            id,
            createdAt,
            model,
            body,
            status: "in_progress",
            output: [],
            text: "",
            prompt,
        });
        res._log = {
            model,
            uid,
            session: session_id ?? null,
            cache: ctx.mode,
            stream: body.stream === true,
            finish_reason: null,
            first_ms: null,
            tool_calls: 0,
            tools_count: tools?.length ?? 0,
            tools_tokens: ctx.toolTokens,
            tools_file: ctx.catalog?.path ?? null,
            upstream_session: ctx.upstreamSessionId,
        };
        const ac = new AbortController();
        res.on("close", () => {
            if (!res.writableEnded) ac.abort();
        });

        const buildOutput = (text, calls) => {
            const output = [];
            if (text || !calls.length) {
                output.push({
                    id: rid("msg_"),
                    type: "message",
                    status: "completed",
                    role: "assistant",
                    content: [
                        {
                            type: "output_text",
                            text: text ?? "",
                            annotations: [],
                        },
                    ],
                });
            }
            for (const c of calls)
                output.push({
                    type: "function_call",
                    id: rid("fc_"),
                    call_id: c.id,
                    name: c.name,
                    arguments: c.arguments,
                    status: "completed",
                });
            return output;
        };

        if (body.stream !== true) {
            try {
                const r = await pool.chat({
                    prompt,
                    items: ctx.items,
                    needTools: Boolean(tools),
                    signal: ac.signal,
                    session_id: ctx.upstreamSessionId,
                    accountLabel: ctx.account,
                    requiredAccountId: ctx.requiredAccountId,
                    toolCatalog: ctx.catalog,
                });
                res._log.account = r.account;
                const parsed = parseModelReply(r, policy, format);
                res._log.tool = parsed.source;
                res._log.finish_reason = parsed.calls.length
                    ? "tool_calls"
                    : "stop";
                res._log.tool_calls = parsed.calls.length;
                const echo = responsesEcho(parsed.text, parsed.calls);
                recordThreadTurn(session_id, ctx, echo, r, uid);
                saveResponseState(
                    id,
                    ctx,
                    echo,
                    session_id,
                    parsed.calls,
                    baseCallNames,
                    identity,
                );
                const output = buildOutput(parsed.text, parsed.calls);
                const usage = responseUsage(prompt, parsed.text, ctx.toolTokens, parsed.calls);
                res._log.usage = {
                    in: usage.input_tokens,
                    out: usage.output_tokens,
                    images: 0,
                };
                return sendJson(res, 200, {
                    ...base,
                    status: "completed",
                    output,
                    output_text: parsed.text ?? "",
                    usage,
                });
            } catch (e) {
                res._log.error = e.message;
                return sendError(
                    res,
                    upstreamStatus(e),
                    e.message ?? "upstream error",
                    "server_error",
                    e.code ?? null,
                );
            }
        }

        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
        });
        let seq = 0;
        const ev = (type, fields) => {
            if (res.writableEnded) return;
            res.write(
                `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...fields })}\n\n`,
            );
        };
        const keepalive = setInterval(
            () => !res._log.first_payload && res.write(": keepalive\n\n"),
            15000,
        );
        try {
            ev("response.created", { response: base });
            ev("response.in_progress", { response: base });
            const output = [];
            let text = "";
            let outIndex = 0;
            let openMsg = null;
            const openMessage = () => {
                const msgId = rid("msg_");
                const item = {
                    id: msgId,
                    type: "message",
                    status: "in_progress",
                    role: "assistant",
                    content: [],
                };
                const part = { type: "output_text", text: "", annotations: [] };
                ev("response.output_item.added", {
                    output_index: outIndex,
                    item,
                });
                ev("response.content_part.added", {
                    item_id: msgId,
                    output_index: outIndex,
                    content_index: 0,
                    part,
                });
                openMsg = { msgId, item, part, outIndex };
            };
            const delta = (t) => {
                if (!openMsg) openMessage();
                markStreamPayload(res, "text");
                openMsg.part.text += t;
                ev("response.output_text.delta", {
                    item_id: openMsg.msgId,
                    output_index: openMsg.outIndex,
                    content_index: 0,
                    delta: t,
                });
            };
            const closeMessage = () => {
                if (!openMsg) return;
                const { msgId, outIndex: oi, part } = openMsg;
                ev("response.output_text.done", {
                    item_id: msgId,
                    output_index: oi,
                    content_index: 0,
                    text: part.text,
                });
                ev("response.content_part.done", {
                    item_id: msgId,
                    output_index: oi,
                    content_index: 0,
                    part,
                });
                ev("response.output_item.done", {
                    output_index: oi,
                    item: {
                        ...openMsg.item,
                        status: "completed",
                        content: [part],
                    },
                });
                output.push({
                    ...openMsg.item,
                    status: "completed",
                    content: [part],
                });
                openMsg = null;
                outIndex += 1;
            };
            if (tools || format) {
                const r = await pool.chat({
                    prompt,
                    items: ctx.items,
                    needTools: Boolean(tools),
                    signal: ac.signal,
                    session_id: ctx.upstreamSessionId,
                    accountLabel: ctx.account,
                    requiredAccountId: ctx.requiredAccountId,
                    toolCatalog: ctx.catalog,
                    onText: (text) => markUpstreamText(res, text),
                });
                res._log.account = r.account;
                const parsed = parseModelReply(r, policy, format);
                res._log.tool = parsed.source;
                res._log.finish_reason = parsed.calls.length
                    ? "tool_calls"
                    : "stop";
                res._log.tool_calls = parsed.calls.length;
                const echo = responsesEcho(parsed.text, parsed.calls);
                recordThreadTurn(session_id, ctx, echo, r, uid);
                saveResponseState(
                    id,
                    ctx,
                    echo,
                    session_id,
                    parsed.calls,
                    baseCallNames,
                    identity,
                );
                text = parsed.text;
                if (text || !parsed.calls.length) {
                    openMessage();
                    if (text) delta(text);
                    closeMessage();
                }
                for (const c of parsed.calls) {
                    const fcId = rid("fc_");
                    const item = {
                        id: fcId,
                        type: "function_call",
                        status: "in_progress",
                        call_id: c.id,
                        name: c.name,
                        arguments: "",
                    };
                    markStreamPayload(res, "tool_call");
                    ev("response.output_item.added", {
                        output_index: outIndex,
                        item,
                    });
                    ev("response.function_call_arguments.delta", {
                        item_id: fcId,
                        output_index: outIndex,
                        delta: c.arguments,
                    });
                    ev("response.function_call_arguments.done", {
                        item_id: fcId,
                        output_index: outIndex,
                        arguments: c.arguments,
                    });
                    const done = {
                        ...item,
                        status: "completed",
                        arguments: c.arguments,
                    };
                    ev("response.output_item.done", {
                        output_index: outIndex,
                        item: done,
                    });
                    output.push(done);
                    outIndex += 1;
                }
            } else {
                const r = await pool.chat({
                    prompt,
                    items: ctx.items,
                    needTools: Boolean(tools),
                    session_id: ctx.upstreamSessionId,
                    accountLabel: ctx.account,
                    requiredAccountId: ctx.requiredAccountId,
                    toolCatalog: ctx.catalog,
                    signal: ac.signal,
                    onText: (t) => {
                        if (!t) return;
                        markUpstreamText(res, t);
                        delta(t);
                    },
                });
                res._log.account = r.account;
                res._log.finish_reason = "stop";
                const sent = openMsg?.part.text ?? "";
                const rest = undeliveredText(r.text, sent);
                if (rest) delta(rest);
                text = sent + rest;
                const echo = responsesEcho(text, null);
                recordThreadTurn(session_id, ctx, echo, r, uid);
                saveResponseState(
                    id,
                    ctx,
                    echo,
                    session_id,
                    [],
                    baseCallNames,
                    identity,
                );
                closeMessage();
            }
            const final = {
                ...responseObject({
                    id,
                    createdAt,
                    model,
                    body,
                    status: "completed",
                    output,
                    text,
                    prompt,
                    toolTokens: ctx.toolTokens,
                }),
            };
            res._log.usage = {
                in: final.usage.input_tokens,
                out: final.usage.output_tokens,
                images: 0,
            };
            ev("response.completed", { response: final });
            res.end();
        } catch (e) {
            res._log.error = e.message;
            ev("error", {
                code: e.code ?? "upstream_error",
                message: redactDiagnostic(e.message) ?? "upstream error",
                param: null,
            });
            ev("response.failed", {
                response: {
                    ...base,
                    status: "failed",
                    error: {
                        code: e.code ?? "server_error",
                        message: redactDiagnostic(e.message) ?? "upstream error",
                    },
                },
            });
            res.end();
        } finally {
            clearInterval(keepalive);
        }
    });
}
