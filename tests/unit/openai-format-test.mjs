import assert from "node:assert/strict";
import { responsesMessages, responseObject } from "../../src/api/openai-format.mjs";

for (const args of [{ n: 1 }, '{"n":1}', ""]) {
    const state = responsesMessages({
        instructions: "Be brief",
        input: [
            { type: "function_call", name: "count", call_id: "x", arguments: args },
            { type: "function_call_output", call_id: "x", output: 1 },
        ],
    });
    assert.equal(state.hasInput, true);
    assert.equal(state.messages[0].role, "system");
    const json = state.messages[1].content.slice("<tool_call>".length, -"</tool_call>".length);
    assert.deepEqual(JSON.parse(json), { name: "count", arguments: args ? { n: 1 } : {} });
    assert.deepEqual(state.messages[2], { role: "tool", name: "count", content: "1" });
}

for (const input of [undefined, [], [null], 42]) {
    assert.equal(responsesMessages({ instructions: "Hi", input }).hasInput, false);
}
const params = { body: {}, prompt: "abcd", text: "hello", toolTokens: 3 };
assert.equal(responseObject({ ...params, status: "in_progress" }).usage, null);
assert.equal(responseObject({ ...params, status: "completed" }).usage.total_tokens, 6);
