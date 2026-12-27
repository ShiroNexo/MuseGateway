import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dir = await mkdtemp(join(tmpdir(), "muse-tool-usage-"));
const project = join(dir, "project");
const key = "tool-usage-test-key";
await mkdir(project);
Object.assign(process.env, {
    MUSE_API_KEYS: key + ",secondary-tool-test-key",
    MUSE_ADMIN_KEY: key,
    MUSE_DATA_DIR: dir,
    MUSE_ACCOUNTS_FILE: join(dir, "accounts.json"),
    MUSE_REQUESTS_LOG_FILE: join(dir, "requests.jsonl"),
    MUSE_THREAD_CACHE_FILE: join(dir, "threads.json"),
    MUSE_SESSION_USAGE_FILE: join(dir, "usage.json"),
    MUSE_MEDIA_DIR: join(dir, "media"),
    MUSE_COOKIE_FILE: join(dir, "no-cookie.txt"),
    MUSE_SANDBOX_ROOT: project,
    MUSE_SANDBOX_ROOTS: project,
});

let server;
try {
    const { pool } = await import("../../src/accounts/service.mjs");
    const { handleRequest } = await import("../../src/api/router.mjs");
    const { flushThreadCache, flushSessionUsage } = await import("../../src/sessions/state.mjs");
    const { flushRequestLogs } = await import("../../src/api/request-log.mjs");

    const definition = {
        name: "lookup_demo",
        parameters: { type: "object", properties: { exhibit: { type: "string" } }, required: ["exhibit"], additionalProperties: false },
    };
    const chatTool = { type: "function", function: definition };
    const responseTool = { type: "function", ...definition };
    const args = JSON.stringify({ exhibit: "demo-clock" });
    const tagged = "<tool_call>" + JSON.stringify({ name: definition.name, arguments: args }) + "</tool_call>";
    const expectedOutputTokens = Math.ceil(definition.name.length / 4) + Math.ceil(args.length / 4);
    const upstream = [];

    pool.chat = async ({ prompt, needTools, toolCatalog, onText, onMessage }) => {
        upstream.push({ prompt, needTools, toolCatalog });
        if (prompt.includes("Fixture deadline.")) {
            const diagnostic = 'Bearer private-A ?auth_token=private-B&ok=yes {"accessToken":"private-C"} hatch_sess=private-D Cookie: name=private-E';
            throw Object.assign(Error(diagnostic), { code: "chat_timeout" });
        }
        if (prompt.includes("Fixture recovered.")) {
            onText?.("alpha");
            return { text: "alpha beta", from_history: true, account: "fixture" };
        }
        const jsonReply = [
            ["Fixture JSON.", String.fromCharCode(96).repeat(3) + "json\n" + '{"answer":"ok"}' + "\n" + String.fromCharCode(96).repeat(3)],
            ["Fixture invalid JSON.", "not json"],
            ["Fixture wrong schema.", '{"answer":3}'],
            ["Fixture array JSON.", '["ok"]'],
            ["Fixture tool-shaped JSON.", JSON.stringify({ name: definition.name, arguments: { exhibit: "demo-clock" } })],
        ].find(([marker]) => prompt.includes(marker));
        if (jsonReply) {
            const text = jsonReply[1];
            onText?.(text.slice(0, 4));
            onText?.(text.slice(4));
            onMessage?.(text);
            return { text, account: "fixture" };
        }
        if (prompt.includes("Fixture parallel.")) {
            const text = tagged + "\n" + tagged;
            onText?.(text);
            onMessage?.(text);
            return { text, toolOutput: text, account: "fixture" };
        }
        const alternate = [
            ["Fixture missing field.", {}],
            ["Fixture wrong type.", { exhibit: 7 }],
            ["Fixture extra field.", { exhibit: "demo-clock", extra: true }],
            ["Fixture array.", ["demo-clock"]],
        ].find(([marker]) => prompt.includes(marker));
        const responseTag = alternate
            ? "<tool_call>" + JSON.stringify({ name: definition.name, arguments: alternate[1] }) + "</tool_call>"
            : tagged;
        const noCall = prompt.includes("Fixture no call.");
        const text = needTools && !noCall ? responseTag : "Direct answer.";
        onText?.(text);
        onMessage?.(text);
        await delay(15);
        return { text, toolOutput: noCall ? null : responseTag, account: "fixture" };
    };
    pool.fsAccount = () => ({ label: "fixture" });
    pool.fsList = async () => ({ entries: [] });
    pool.fsRead = async () => { throw Object.assign(new Error("HTTP 404"), { status: 404 }); };
    pool.fsWrite = async () => {};
    pool.fsMkdir = async () => {};

    server = http.createServer(handleRequest);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
    const post = async (endpoint, body) => {
        const response = await fetch(base + endpoint, { method: "POST", headers, body: JSON.stringify(body) });
        assert.equal(response.status, 200);
        if (!body.stream) return response.json();
        const data = await response.text();
        return data.split(/\r?\n/)
            .filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
            .map(line => JSON.parse(line.slice(6)));
    };
    const chat = (user, overrides = {}) => post("/v1/chat/completions", {
        model: "muse-chat", user, tools: [chatTool],
        messages: [{ role: "user", content: "Test tool controls." }],
        ...overrides,
    });
    const responses = (user, overrides = {}) => post("/v1/responses", {
        model: "muse-chat", user, tools: [responseTool], input: "Test tool controls.", ...overrides,
    });

    try {
        const disabled = await chat("disabled-chat", { tool_choice: "none" });
        assert.equal(disabled.choices[0].finish_reason, "stop");
        assert.equal(disabled.choices[0].message.tool_calls, undefined);
        assert.equal(upstream.at(-1).needTools, false);
        assert.equal(upstream.at(-1).toolCatalog, null);
        assert.doesNotMatch(upstream.at(-1).prompt, /Available client tools/);

        const plainStream = await chat("disabled-stream", { stream: true, tool_choice: "none" });
        assert.ok(plainStream.some(chunk => chunk.choices[0]?.delta.content === "Direct answer."));
        assert.ok(plainStream.every(chunk => chunk.usage === undefined));

        const sync = await chat("sync-tool");
        assert.match(upstream.at(-1).prompt, /Muse's built-in web search/);
        assert.equal(sync.choices[0].finish_reason, "tool_calls");
        assert.equal(sync.usage.completion_tokens, expectedOutputTokens);

        const streamed = await chat("stream-tool", {
            stream: true, stream_options: { include_usage: true },
        });
        assert.ok(streamed.some(chunk => chunk.choices[0]?.delta.tool_calls));
        assert.ok(streamed.slice(0, -1).every(chunk => chunk.usage === null));
        assert.deepEqual(streamed.at(-1).choices, []);
        assert.equal(streamed.at(-1).usage.completion_tokens, expectedOutputTokens);

        const disabledResponse = await responses("disabled-response", { tool_choice: "none" });
        assert.equal(disabledResponse.tool_choice, "none");
        assert.ok(disabledResponse.output.every(item => item.type !== "function_call"));
        assert.equal(upstream.at(-1).needTools, false);

        const syncResponse = await responses("sync-response");
        assert.equal(syncResponse.usage.output_tokens, expectedOutputTokens);

        const responseEvents = await responses("stream-response", { stream: true });
        assert.match(upstream.at(-1).prompt, /Muse's built-in web search/);
        const completed = responseEvents.find(event => event.type === "response.completed");
        assert.ok(responseEvents.some(event => event.type === "response.function_call_arguments.delta"));
        assert.equal(completed.response.usage.output_tokens, expectedOutputTokens);

        const sandboxDisabled = await chat("disabled-sandbox", { model: "muse-sandbox", tool_choice: "none" });
        assert.equal(sandboxDisabled.choices[0].message.tool_calls, undefined);
        assert.equal(upstream.at(-1).needTools, false);

        const sandboxEvents = await chat("stream-sandbox", {
            model: "muse-sandbox", stream: true, stream_options: { include_usage: true },
        });
        assert.ok(sandboxEvents.some(chunk => chunk.choices[0]?.delta.tool_calls));
        assert.equal(sandboxEvents.at(-1).usage.completion_tokens, expectedOutputTokens);


        const required = await chat("required-valid", { tool_choice: "required" });
        assert.equal(required.choices[0].finish_reason, "tool_calls");
        assert.match(upstream.at(-1).prompt, /call at least one listed client tool/);

        const unused = { type: "function", function: { name: "unused_demo", parameters: { type: "object" } } };
        const forced = await chat("forced-chat", {
            tools: [unused, chatTool],
            tool_choice: { type: "function", function: { name: definition.name } },
        });
        assert.equal(forced.choices[0].message.tool_calls[0].function.name, definition.name);
        assert.match(upstream.at(-1).prompt, /Call only that client tool/);
        assert.deepEqual(JSON.parse(upstream.at(-1).toolCatalog.json).map(tool => tool.name), [definition.name]);

        const forcedResponse = await responses("forced-response", {
            tools: [{ type: "function", ...unused.function }, responseTool],
            tool_choice: { type: "function", name: definition.name },
        });
        assert.equal(forcedResponse.output[0].name, definition.name);
        assert.equal(forcedResponse.tool_choice.name, definition.name);

        const sandboxForced = await chat("forced-sandbox", {
            model: "muse-sandbox",
            tool_choice: { type: "function", function: { name: definition.name } },
        });
        assert.equal(sandboxForced.choices[0].message.tool_calls[0].function.name, definition.name);
        assert.match(upstream.at(-1).prompt, /Call only that client tool/);

        const rawChat = (body) => fetch(base + "/v1/chat/completions", {
            method: "POST",
            headers,
            body: JSON.stringify({
                model: "muse-chat",
                tools: [chatTool],
                messages: [{ role: "user", content: "Test tool policy." }],
                ...body,
            }),
        });
        async function assertError(body, status, code) {
            const response = await rawChat(body);
            assert.equal(response.status, status);
            assert.equal((await response.json()).error.code, code);
        }
        const beforeErrors = upstream.length;
        await assertError({ tool_choice: "required", tools: [] }, 400, "invalid_tool_choice");
        await assertError({ tool_choice: { type: "function", function: { name: "not_listed" } } }, 400, "invalid_tool_choice");
        await assertError({ tool_choice: "sometimes" }, 400, "invalid_tool_choice");
        await assertError({ tools: [chatTool, chatTool] }, 400, "invalid_tools");
        await assertError({
            tools: [{ type: "function", function: { name: definition.name, parameters: { type: "typo" } } }],
        }, 400, "invalid_tool_schema");
        assert.equal(upstream.length, beforeErrors);

        const modeMessages = (content) => [{ role: "user", content }];
        await assertError({ tool_choice: "required", messages: modeMessages("Fixture no call.") }, 502, "tool_call_required");
        await assertError({
            tools: [unused, chatTool],
            tool_choice: { type: "function", function: { name: "unused_demo" } },
        }, 502, "tool_call_required");
        for (const marker of ["missing field", "wrong type", "extra field", "array"])
            await assertError({ messages: modeMessages("Fixture " + marker + ".") }, 502, "invalid_tool_arguments");

        const invalidStream = await rawChat({ user: "fixture-stream-failure", stream: true, messages: modeMessages("Fixture wrong type.") });
        assert.equal(invalidStream.status, 200);
        const errorSse = await invalidStream.text();
        assert.match(errorSse, /invalid_tool_arguments/);
        assert.doesNotMatch(errorSse, /"tool_calls":\[/);


        const recoveredChat = await chat("history-chat", {
            tool_choice: "none", stream: true, messages: modeMessages("Fixture recovered."),
        });
        assert.equal(recoveredChat.map(chunk => chunk.choices[0]?.delta.content ?? "").join(""), "alpha beta");

        const recoveredResponses = await responses("history-responses", {
            tool_choice: "none", stream: true, input: "Fixture recovered.",
        });
        const historyCompleted = recoveredResponses.find(event => event.type === "response.completed").response;
        assert.equal(historyCompleted.output_text, "alpha beta");
        assert.equal(historyCompleted.output[0].content[0].text, "alpha beta");
        assert.equal(recoveredResponses.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""), "alpha beta");

        const recoveredNative = await chat("history-native", {
            model: "muse-sandbox", tool_choice: "none", stream: true, messages: modeMessages("Fixture recovered."),
        });
        assert.equal(recoveredNative.map(chunk => chunk.choices[0]?.delta.content ?? "").join(""), "alpha beta");


        const jsonSchema = {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
        };
        const responseFormat = { type: "json_schema", json_schema: { name: "answer", schema: jsonSchema } };
        const textFormat = { type: "json_schema", name: "answer", schema: jsonSchema };
        const jsonChat = await chat("json-chat", {
            tools: [], response_format: responseFormat, messages: modeMessages("Fixture JSON."),
        });
        assert.deepEqual(JSON.parse(jsonChat.choices[0].message.content), { answer: "ok" });
        assert.match(upstream.at(-1).prompt, /schema/);

        const jsonResponse = await responses("json-response", {
            tools: [], text: { format: textFormat }, input: "Fixture JSON.", stream: true,
        });
        const jsonComplete = jsonResponse.find(event => event.type === "response.completed").response;
        assert.deepEqual(jsonComplete.text.format, textFormat);
        assert.deepEqual(JSON.parse(jsonComplete.output_text), { answer: "ok" });
        assert.deepEqual(JSON.parse(jsonComplete.output[0].content[0].text), { answer: "ok" });

        const jsonNative = await chat("json-native", {
            model: "muse-sandbox", tools: [], response_format: responseFormat,
            messages: modeMessages("Fixture JSON."), stream: true,
        });
        assert.deepEqual(JSON.parse(jsonNative.map(chunk => chunk.choices[0]?.delta.content ?? "").join("")), { answer: "ok" });

        const jsonNamed = await chat("json-named-field", {
            response_format: { type: "json_object" }, messages: modeMessages("Fixture tool-shaped JSON."),
        });
        assert.equal(jsonNamed.choices[0].message.tool_calls, undefined);
        assert.equal(JSON.parse(jsonNamed.choices[0].message.content).name, definition.name);

        const toolBeforeJson = await chat("tool-before-json", { response_format: responseFormat });
        assert.equal(toolBeforeJson.choices[0].finish_reason, "tool_calls");
        assert.equal(toolBeforeJson.choices[0].message.content, null);

        await assertError({ response_format: { type: "yaml" } }, 400, "invalid_response_format");
        await assertError({ response_format: { type: "json_schema", json_schema: { schema: { type: "typo" } } } }, 400, "invalid_response_schema");
        await assertError({ response_format: responseFormat, tools: [], messages: modeMessages("Fixture invalid JSON.") }, 502, "invalid_structured_output");
        await assertError({ response_format: { type: "json_object" }, tools: [], messages: modeMessages("Fixture array JSON.") }, 502, "invalid_structured_output");

        const badResponse = await responses("json-response-error", {
            tools: [], text: { format: textFormat }, input: "Fixture wrong schema.", stream: true,
        });
        assert.ok(badResponse.some(event => event.type === "error" && event.code === "invalid_structured_output"));
        assert.ok(badResponse.every(event => event.type !== "response.output_text.delta"));

        const parallel = await chat("parallel-allowed", { messages: modeMessages("Fixture parallel.") });
        assert.equal(parallel.choices[0].message.tool_calls.length, 2);
        await assertError({ parallel_tool_calls: "no" }, 400, "invalid_parallel_tool_calls");
        await assertError({ parallel_tool_calls: false, messages: modeMessages("Fixture parallel.") }, 502, "parallel_tool_calls_disabled");
        assert.match(upstream.at(-1).prompt, /at most one client tool/);
        const serial = await responses("serial-response", { parallel_tool_calls: false });
        assert.equal(serial.parallel_tool_calls, false);
        assert.equal(serial.output.filter(item => item.type === "function_call").length, 1);
        const serialError = await responses("serial-response-error", {
            parallel_tool_calls: false, input: "Fixture parallel.", stream: true,
        });
        assert.ok(serialError.some(event => event.type === "error" && event.code === "parallel_tool_calls_disabled"));
        assert.ok(serialError.every(event => event.type !== "response.function_call_arguments.delta"));

        const firstResponse = await responses("continuation-owner", { tools: [], input: "Remember this fixture." });
        const continued = await responses("continuation-owner", { tools: [], previous_response_id: firstResponse.id, input: "Continue the fixture." });
        assert.equal(continued.previous_response_id, firstResponse.id);
        const previousErrors = [
            { id: "missing", key, user: "continuation-owner" },
            { id: firstResponse.id, key: "secondary-tool-test-key", user: "continuation-owner" },
            { id: firstResponse.id, key, user: "other-user" },
            { id: firstResponse.id, key, user: undefined },
        ];
        for (const item of previousErrors) {
            const response = await fetch(base + "/v1/responses", {
                method: "POST",
                headers: { ...headers, Authorization: "Bearer " + item.key },
                body: JSON.stringify({ input: "Continue the fixture.", user: item.user, previous_response_id: item.id }),
            });
            assert.equal(response.status, 404);
            assert.equal((await response.json()).error.code, "previous_response_not_found");
        }

        for (const stream of [false, true]) {
            for (const endpoint of ["/v1/chat/completions", "/v1/responses"]) {
                const input = "Fixture deadline.";
                const response = await fetch(base + endpoint, {
                    method: "POST", headers,
                    body: JSON.stringify({ model: "muse-chat", stream, input,
                        messages: [{ role: "user", content: input }] }),
                });
                assert.equal(response.status, stream ? 200 : 504);
                const body = await response.text();
                assert.match(body, /chat_timeout/);
                assert.match(body, /REDACTED/);
                assert.doesNotMatch(body, /private-/);
            }
        }
        await flushRequestLogs();
        const diskLog = await readFile(process.env.MUSE_REQUESTS_LOG_FILE, "utf8");
        assert.doesNotMatch(diskLog, /private-/);
        assert.match(diskLog, /REDACTED/);
        const errorLogs = await fetch(base + "/admin/requests?status=errors", { headers }).then(res => res.json());
        const bufferedError = errorLogs.data.find(log => log.uid === "fixture-stream-failure");
        assert.equal(bufferedError?.status, 200);
        assert.ok(bufferedError?.error);
        const stats = await fetch(base + "/admin/stats", { headers }).then(res => res.json());
        const quota = await fetch(base + "/admin/quota", { headers }).then(res => res.json());
        assert.equal(stats.errors, errorLogs.data.length);
        assert.equal(quota.recent.errors, stats.errors);

        const logs = await fetch(base + "/admin/requests?limit=100", { headers }).then(res => res.json());
        const byUser = new Map(logs.data.map(row => [row.uid, row]));
        for (const user of ["disabled-chat", "disabled-response", "disabled-sandbox", "disabled-stream"]) {
            const log = byUser.get(user);
            assert.equal(log.tools_count, 0, user);
            assert.equal(log.tools_tokens, 0, user);
            assert.equal(log.tools_file, null, user);
        }
        for (const user of ["stream-tool", "stream-response", "stream-sandbox"]) {
            const log = byUser.get(user);
            assert.equal(log.usage.out, expectedOutputTokens, user);
            assert.equal(log.first_payload, "tool_call", user);
            assert.equal(typeof log.upstream_first_ms, "number", user);
            assert.ok(log.first_ms >= log.upstream_first_ms && log.ms >= log.first_ms, user);
        }
        assert.equal(byUser.get("sync-tool").first_ms, null);
        assert.equal(byUser.get("disabled-stream").first_payload, "text");
    } finally {
        await new Promise(resolve => server.close(resolve));
        server = null;
        await Promise.all([flushThreadCache(), flushSessionUsage(), flushRequestLogs()]);
    }
    console.log("Tool choice, usage, and SSE timing verified.");
} finally {
    if (server) server.close();
    await rm(dir, { recursive: true, force: true });
}
