import { enqueueChat } from "./chat-tasks.mjs";
import { redactDiagnostic } from "../diagnostics.mjs";
import { pool } from "../accounts/service.mjs";
import { upstreamStatus, markStreamPayload, markUpstreamText, undeliveredText, sendJson, sendError, sseWrite } from "./http.mjs";
import { rid } from "./ids.mjs";
import { chatReplyImages } from "./media.mjs";
import { usageOf, toolCallDelta, parseModelReply, chatEcho } from "./openai-format.mjs";
import { normalizeMessages } from "./openai.mjs";
import { prepareToolPolicy } from "./tool-policy.mjs";
import { prepareOutputFormat, turnInstructions } from "./output-format.mjs";
import { MODELS } from "../config/settings.mjs";
import {
    uidOf,
    withSessionLock,
    prepareRegularPrompt,
    recordThreadTurn,
    pickSession,
} from "../sessions/state.mjs";

export async function handleChat(req, res, body) {
    const messages = body.messages;
    if (!Array.isArray(messages) || !messages.length)
        return sendError(res, 400, "messages must be a non-empty array");
    const policy = prepareToolPolicy(body);
    const { tools } = policy;
    const format = prepareOutputFormat(body.response_format, "response_format");
    const instructions = turnInstructions(policy, format);
    const uid = uidOf(body);
    const session_id = pickSession(req, body, body.session_alias === undefined ? normalizeMessages(messages) : null);
    const stream = body.stream === true;
    const model = typeof body.model === "string" && body.model ? body.model : MODELS[0];
    const metadata = { model, uid, session: session_id, stream, tools_count: tools?.length ?? 0 };
    if (body.async === true) {
        if (stream) return sendError(res, 400, "Async chat does not support streaming");
        return enqueueChat(req, res, metadata, execute);
    }
    const ac = new AbortController();
    res.on("close", () => {
        if (!res.writableEnded) ac.abort();
    });
    res._log = metadata;
    try {
        const result = await execute(ac.signal, metadata);
        if (!stream && !ac.signal.aborted) return sendJson(res, 200, result);
    } catch (e) {
        if (ac.signal.aborted) return;
        metadata.error = e.message;
        if (!metadata.cache) throw e;
        return sendError(res, upstreamStatus(e), e.message ?? "upstream error", "upstream_error", e.code ?? null);
    }

    function execute(signal, log, onStart) {
        return withSessionLock(session_id, async () => {
            signal.throwIfAborted();
            onStart?.();
            const ctx = await prepareRegularPrompt(messages, tools, session_id, instructions, body.session_alias);
            signal.throwIfAborted();
            const prompt = ctx.prompt;
            if (!prompt.trim()) throw Object.assign(Error("empty prompt"), { status: 400 });
            const id = rid("chatcmpl-");
            const created = Math.floor(Date.now() / 1000);
            Object.assign(log, {
                cache: ctx.mode, finish_reason: null, first_ms: null, tool_calls: 0,
                tools_tokens: ctx.toolTokens, tools_file: ctx.catalog?.path ?? null,
                upstream_session: ctx.upstreamSessionId,
            });
            if (stream) return streamReply(ctx, prompt, id, created, signal);
            const r = await pool.chat({
                prompt,
                items: ctx.items,
                needTools: Boolean(tools),
                signal,
                session_id: ctx.upstreamSessionId,
                accountLabel: ctx.account,
                requiredAccountId: ctx.requiredAccountId,
                toolCatalog: ctx.catalog,
            });
            signal.throwIfAborted();
            log.account = r.account;
            const parsed = parseModelReply(r, policy, format);
            log.tool = parsed.source;
            log.finish_reason = parsed.calls.length
                ? "tool_calls"
                : "stop";
            log.tool_calls = parsed.calls.length;
            recordThreadTurn(
                session_id,
                ctx,
                chatEcho(parsed.text, parsed.calls),
                r,
                uid,
            );
            const message = {
                role: "assistant",
                content: parsed.text || (parsed.calls.length ? null : ""),
            };
            if (parsed.calls.length)
                message.tool_calls = parsed.calls.map((c) => ({
                    id: c.id,
                    type: "function",
                    function: { name: c.name, arguments: c.arguments },
                }));
            const images = await chatReplyImages(req, r);
            const u = usageOf(prompt, parsed.text ?? "", ctx.toolTokens, parsed.calls);
            log.usage = {
                in: u.prompt_tokens,
                out: u.completion_tokens,
                images: images.length,
            };
            if (images.length) message.images = images;
            return {
                id,
                object: "chat.completion",
                created,
                model,
                choices: [
                    {
                        index: 0,
                        message,
                        finish_reason: parsed.calls.length
                            ? "tool_calls"
                            : "stop",
                    },
                ],
                usage: {
                    prompt_tokens: u.prompt_tokens,
                    completion_tokens: u.completion_tokens,
                    total_tokens: u.total_tokens,
                },
            };
        }, signal);
    }

    async function streamReply(ctx, prompt, id, created, signal) {
        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
        });
        const includeUsage = body.stream_options?.include_usage === true;
        const chunk = (delta, finish = null, usage = null) => {
            if (delta.content) markStreamPayload(res, "text");
            else if (delta.tool_calls?.length) markStreamPayload(res, "tool_call");
            else if (delta.images?.length) markStreamPayload(res, "image");
            sseWrite(
                res,
                JSON.stringify({
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model,
                    choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }],
                    ...(includeUsage ? { usage } : {}),
                }),
            );
        };
        let outText = "";
        let calls = [];
        const keepalive = setInterval(
            () => !res._log.first_payload && res.write(": keepalive\n\n"),
            15000,
        );
        try {
            chunk({ role: "assistant", content: "" });
            let r;
            if (tools || format) {
                // Tool calls must be parsed from the full reply, so buffer and emit at the end.
                r = await pool.chat({
                    prompt,
                    items: ctx.items,
                    needTools: Boolean(tools),
                    signal,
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
                recordThreadTurn(
                    session_id,
                    ctx,
                    chatEcho(parsed.text, parsed.calls),
                    r,
                    uid,
                );
                outText = parsed.text ?? "";
                calls = parsed.calls;
                if (parsed.text) chunk({ content: parsed.text });
                if (parsed.calls.length)
                    for (const [i, c] of parsed.calls.entries())
                        chunk({ tool_calls: [toolCallDelta(i, c)] });
            } else {
                r = await pool.chat({
                    prompt,
                    items: ctx.items,
                    needTools: Boolean(tools),
                    session_id: ctx.upstreamSessionId,
                    accountLabel: ctx.account,
                    requiredAccountId: ctx.requiredAccountId,
                    toolCatalog: ctx.catalog,
                    signal,
                    onText: (t) => {
                        if (!t) return;
                        markUpstreamText(res, t);
                        outText += t;
                        chunk({ content: t });
                    },
                });
                res._log.account = r.account;
                res._log.finish_reason = "stop";
                const rest = undeliveredText(r.text, outText);
                if (rest) {
                    outText += rest;
                    chunk({ content: rest });
                }
                recordThreadTurn(
                    session_id,
                    ctx,
                    chatEcho(outText, null),
                    r,
                    uid,
                );
            }
            const images = await chatReplyImages(req, r);
            if (images.length) chunk({ images });
            const { prompt_tokens, completion_tokens, total_tokens } = usageOf(prompt, outText, ctx.toolTokens, calls);
            res._log.usage = { in: prompt_tokens, out: completion_tokens, images: images.length };
            chunk({}, res._log.finish_reason);
            if (includeUsage) chunk({}, null, { prompt_tokens, completion_tokens, total_tokens });
            sseWrite(res, "[DONE]");
            res.end();
        } catch (e) {
            res._log.error = e.message;
            sseWrite(
                res,
                JSON.stringify({
                    error: {
                        message: redactDiagnostic(e.message) ?? "upstream error",
                        type: "upstream_error",
                        code: e.code ?? null,
                    },
                }),
            );
            sseWrite(res, "[DONE]");
            res.end();
        } finally {
            clearInterval(keepalive);
        }
    }
}
