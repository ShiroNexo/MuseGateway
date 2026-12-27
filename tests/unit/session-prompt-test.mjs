import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "muse-session-prompt-"));
process.env.MUSE_DATA_DIR = dir;
process.env.MUSE_ACCOUNTS_FILE = join(dir, "accounts.json");
process.env.MUSE_COOKIE_FILE = join(dir, "no-cookie.txt");
process.env.MUSE_THREAD_CACHE_FILE = join(dir, "threads.json");
process.env.MUSE_SESSION_USAGE_FILE = join(dir, "usage.json");

try {
    const { toolCatalogFor } = await import("../../src/api/tool-catalog.mjs");
    const {
        resolvePrompt, recordThreadTurn, flushThreadCache, flushSessionUsage,
        saveResponseState, getResponseState, pickSession,
    } = await import("../../src/sessions/state.mjs");
    try {
        const session = randomUUID();
        const tools = [{ type: "function", function: { name: "lookup" } }];
        const catalog = toolCatalogFor(tools, session);
        const first = [{ role: "user", content: "Find the report." }];
        const reply = { role: "assistant", content: "Found it." };
        const followUp = [...first, reply, { role: "user", content: "Summarize it." }];

        const initial = resolvePrompt(first, tools, session, catalog);
        assert.equal(initial.mode, "full-new");
        assert.equal(initial.toolTokens, catalog.tokens);
        recordThreadTurn(session, initial, [reply], {});

        const delta = resolvePrompt(followUp, tools, session, catalog);
        assert.equal(delta.mode, "delta:1");
        assert.equal(delta.toolTokens, 0);
        assert.equal(delta.catalog, catalog);
        assert.match(delta.prompt, /Tool-call reminder/);

        const required = resolvePrompt(followUp, tools, session, catalog, "Call at least one tool.");
        assert.equal(required.mode, "delta:1");
        assert.equal(required.toolTokens, 0);
        assert.match(required.prompt, /Call at least one tool/);

        const retry = resolvePrompt([...first, reply], tools, session, catalog);
        assert.equal(retry.mode, "delta:retry");
        assert.equal(retry.toolTokens, 0);
        for (const { prompt } of [initial, delta, retry]) {
            assert.match(prompt, /Muse's built-in web search/);
            assert.match(prompt, /Do not call Tavily or another client search tool unless explicitly requested/);
            assert.match(prompt, /Use client tools for workspace tasks/);
            assert.doesNotMatch(prompt, /use a built-in tool, or answer/);
        }

        const changedTools = [{ type: "function", function: { name: "summarize" } }];
        const changedCatalog = toolCatalogFor(changedTools, session);
        const changed = resolvePrompt(followUp, changedTools, session, changedCatalog);
        assert.equal(changed.mode, "delta:1");
        assert.equal(changed.toolTokens, changedCatalog.tokens);
        assert.ok(changed.prompt.includes(changedCatalog.path));
        const changedRetry = resolvePrompt([...first, reply], changedTools, session, changedCatalog);
        assert.equal(changedRetry.mode, "delta:retry");
        assert.equal(changedRetry.toolTokens, changedCatalog.tokens);

        const reset = resolvePrompt([{ role: "user", content: "New history." }], tools, session, catalog);
        assert.equal(reset.mode, "full-reset");
        assert.equal(reset.toolTokens, catalog.tokens);
        recordThreadTurn(session, initial, [reply], {}, "alice");
        assert.equal(pickSession({ headers: {} }, { user: "alice" }, followUp), session);
        assert.notEqual(pickSession({ headers: {} }, {}, followUp), session);
        const identity = { key: "test", uid: "alice" };
        for (let i = 0; i <= 300; i++)
            saveResponseState(i, initial, [], session, [], {}, identity);
        assert.equal(getResponseState(0, identity), null);
        assert.equal(getResponseState(1, identity).session_id, session);
        assert.equal(getResponseState(300, identity).session_id, session);
    } finally {
        await Promise.all([flushThreadCache(), flushSessionUsage()]);
    }
} finally {
    await rm(dir, { recursive: true, force: true });
}
