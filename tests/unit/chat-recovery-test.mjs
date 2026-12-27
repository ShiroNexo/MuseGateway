import assert from "node:assert/strict";
import { MuseClient } from "../../src/client/muse-client.mjs";

{
    const client = new MuseClient({});
    client.send = {};
    let sent = 0;
    client._sendSF = async () => { sent++; };
    const controller = new AbortController();
    const pending = client.chat("pending", { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { code: "aborted" });
    assert.equal(client.pending.size, 0);
    assert.equal(sent, 2);

    const aborted = client.stream({ path: "/fixture" });
    aborted.abort();
    await assert.rejects(aborted.head, { code: "aborted" });
    assert.equal(await aborted.first, null);
    await aborted.done;
    const empty = client.stream({ path: "/fixture" });
    client.pending.values().next().value({
        kind: "response", status: 200, body: new Uint8Array(), endBody: true,
    });
    await empty.done;
    assert.equal(await empty.first, null);
    assert.equal(client.pending.size, 0);
    await assert.rejects(client.request({ path: "/fixture", timeoutMs: 10 }), /request timeout/);
    assert.equal(client.pending.size, 0);
    assert.equal(sent, 7);
}

const sessionId = "fixture-session";
const messageId = "fixture-request";
const assistantId = "fixture-reply";
const failure = () => Object.assign(Error("fixture disconnect"), { code: "fixture_disconnect" });
const event = (name, payload, seq) => ({
    type: "event", event: name, seq,
    payload: { session_id: sessionId, ...payload },
});

function clientFor(records, { disconnect = false, history = null } = {}) {
    const client = new MuseClient({});
    const observed = { sends: 0, cancels: 0, subscriptions: [], historyRequests: [] };
    client.chatStream = async () => {
        observed.sends++;
        return { session_id: sessionId, message_id: messageId };
    };
    client.cancel = async () => { observed.cancels++; };
    client.history = async (request) => {
        observed.historyRequests.push(request);
        return history;
    };
    client.subscribe = (options, { onRecord }) => {
        observed.subscriptions.push(options);
        let close;
        const done = new Promise((resolve, reject) => {
            close = resolve;
            queueMicrotask(() => {
                for (const record of records) onRecord(record);
                if (disconnect) reject(failure());
            });
        });
        return { head: Promise.resolve({ status: 200 }), done, abort: close };
    };
    return { client, observed };
}

{
    const link = {
        kind: "external_link", message_id: "link-message", id: "source",
        agent_id: "main", transcript_surface: "main_chat", data: { url: "https://example.org/news" },
    };
    const { client } = clientFor([
        event("delta.message_start", { message_id: assistantId, agent_id: "main" }, 1),
        event("delta.text_append", { message_id: assistantId, text: "Source:", chunk_index: 0 }, 2),
        event("delta.presentation", { ...link, agent_id: "other", id: "other", data: { url: "https://other.example/" } }, 3),
        event("delta.presentation", { ...link, data: { url: "javascript:alert(1)" } }, 4),
        event("delta.presentation", link, 5),
        event("delta.presentation_update", link, 6),
        event("delta.message_done", { message_id: assistantId, status: "completed" }, 7),
        event("agent.status", { activity_code: "online" }, 8),
    ]);
    const parts = [];
    const result = await client.chat("test", { timeoutMs: 1500, onText: t => parts.push(t) });
    assert.equal(result.text, "Source: https://example.org/news");
    assert.equal(parts.join(""), result.text);
}

{
    const { client, observed } = clientFor([], { disconnect: true });
    await assert.rejects(client.chat("test", { timeoutMs: 1500 }), (error) =>
        error.code === "fixture_disconnect" && error.turnAccepted === true);
    assert.equal(observed.sends, 1);
    assert.equal(observed.cancels, 1);
}

{
    const first = clientFor([
        event("delta.message_start", { message_id: assistantId, reply_to_message_id: messageId }, 41),
        event("delta.text_append", { message_id: assistantId, text: "alpha", chunk_index: 0, chat_event_seq: 18 }, 42),
    ], { disconnect: true });
    const resumed = clientFor([
        event("delta.text_append", { message_id: assistantId, text: "alpha", chunk_index: 0, chat_event_seq: 18 }, 42),
        event("delta.text_append", { message_id: assistantId, text: " beta", chunk_index: 1, chat_event_seq: 18 }, 43),
        event("delta.message_done", { message_id: assistantId, status: "completed" }, 44),
        event("agent.status", { activity_code: "online" }, 45),
    ]);
    const parts = [];
    const result = await first.client.chat("test", {
        timeoutMs: 1500,
        reconnect: async (previous) => {
            assert.equal(previous, first.client);
            return resumed.client;
        },
        onText: (text) => parts.push(text),
    });
    assert.equal(result.text, "alpha beta");
    assert.deepEqual(parts, ["alpha", " beta"]);
    assert.equal(first.observed.sends, 1);
    assert.equal(resumed.observed.sends, 0);
    assert.equal(first.observed.cancels + resumed.observed.cancels, 0);
    assert.deepEqual(resumed.observed.subscriptions, [{
        session_id: sessionId,
        capabilities: undefined,
        after_stream_seq: 42,
        after_chat_event_seq: 18,
    }]);
}

{
    const first = clientFor([
        event("delta.text_append", { message_id: assistantId, text: "alpha" }),
    ], { disconnect: true });
    const resumed = clientFor([], { history: {
        chat_events: [
            { role: "assistant", status: "completed", content: "unrelated", reply_to_message_id: "another-message" },
            { role: "assistant", status: "completed", content: "alpha beta", reply_to_message_id: messageId },
        ],
    } });
    const result = await first.client.chat("test", { timeoutMs: 1500, reconnect: async () => resumed.client });
    assert.equal(result.text, "alpha beta");
    assert.equal(result.from_history, true);
    assert.equal(first.observed.sends + resumed.observed.sends, 1);
    assert.equal(resumed.observed.subscriptions.length, 0);
    assert.equal(resumed.observed.historyRequests[0].session_id, sessionId);
}

{
    const first = clientFor([], { disconnect: true });
    const resumed = clientFor([], { disconnect: true });
    let attempts = 0;
    await assert.rejects(first.client.chat("test", {
        timeoutMs: 1500,
        reconnect: async () => { attempts++; return resumed.client; },
    }), { code: "fixture_disconnect" });
    assert.equal(attempts, 1);
    assert.equal(first.observed.sends + resumed.observed.sends, 1);
}

{
    const { client, observed } = clientFor([]);
    await assert.rejects(client.chat("wait", { timeoutMs: 25 }), {
        code: "chat_timeout", turnAccepted: true,
    });
    assert.equal(observed.cancels, 1);
    assert.equal(observed.sends, 1);
    client.chatStream = async () => {
        throw Object.assign(Error("request timeout"), { code: "request_timeout" });
    };
    await assert.rejects(client.chat("wait"), { code: "chat_timeout", turnAccepted: false });
}

{
    const { client, observed } = clientFor([], { disconnect: true, history: {
        events: [
            { event_name: "message.assistant", payload: {
                session_id: sessionId, display_text: "matched", reply_to_message_id: messageId,
            } },
            { event_name: "message.assistant", payload: { display_text: "proactive" } },
            { event_name: "message.assistant", reply_to_message_id: messageId,
                payload: { session_id: "other", display_text: "unrelated" } },
            { event_name: "message.assistant", reply_to_message_id: messageId,
                payload: { status: "streaming", display_text: "unfinished" } },
        ],
    } });
    client.ws = { readyState: 1 };
    const recovered = await client.chat("nested", { timeoutMs: 1500 });
    assert.equal(recovered.text, "matched");
    assert.equal(recovered.from_history, true);
    assert.equal(observed.historyRequests.length, 1);
    assert.equal(observed.sends, 1);
    assert.equal(observed.cancels, 0);
}

{
    const { client, observed } = clientFor([]);
    let deliver;
    client.subscribe = (_, { onRecord }) => {
        deliver = onRecord;
        return { head: Promise.resolve({ status: 200 }), done: new Promise(() => {}), abort() {} };
    };
    const pending = client.chat("delayed", { timeoutMs: 1500 });
    await new Promise((resolve) => setImmediate(resolve));
    deliver(event("delta.text_append", { text: "ready" }, 1));
    await new Promise((resolve) => setImmediate(resolve));
    deliver(event("delta.message_done", { status: "completed" }, 2));
    deliver(event("agent.status", { activity_code: "online" }, 3));
    assert.equal((await pending).text, "ready");
    assert.equal(observed.historyRequests.length, 0);
}

console.log("Subscription disconnect, resume cursor, deduplication, and history recovery verified.");
