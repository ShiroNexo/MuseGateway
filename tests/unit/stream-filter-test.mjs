// Pure unit test: streaming tool-markup filter must not leak tags split across chunks.
import assert from "node:assert/strict";
import { createStreamTextFilter } from "../../src/api/openai.mjs";

function run(chunks) {
    const filter = createStreamTextFilter();
    let out = "";
    for (const chunk of chunks) out += filter.feed(chunk);
    out += filter.finish();
    return out;
}

const cases = [
    {
        name: "plain tool_call split",
        chunks: ["Hi ", "<tool", '_call>{"name":"x"}</tool_call>', "!"],
        expected: "Hi !",
    },
    {
        name: "tool_call with attributes split mid-tag",
        chunks: [
            "hello <tool_call ",
            'id="1">',
            '{"name":"bash"}',
            "</tool_call> done",
        ],
        expected: "hello  done",
    },
    {
        name: "atem tag with attributes split",
        chunks: ["x <atem:foo", "bar>", "</atem:foo> y"],
        expected: "x  y",
    },
    {
        name: "invoke with attributes split",
        chunks: ["a <invoke ", 'name="read">', "</invoke> b"],
        expected: "a  b",
    },
    {
        name: "literal non-special tag preserved",
        chunks: ["a <table ", 'class="x">b</table> c'],
        expected: 'a <table class="x">b</table> c',
    },
    {
        name: "loose partial tag dropped at finish",
        chunks: ["ok <tool_call "],
        expected: "ok ",
    },
];

for (const c of cases) {
    assert.equal(run(c.chunks), c.expected, c.name);
}

console.log("stream filter unit tests: ok");
