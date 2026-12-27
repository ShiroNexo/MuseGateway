import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "muse-spaces-test-"));
const adminKey = "spaces-test-admin";
const clientKey = "spaces-test-client";
Object.assign(process.env, {
    MUSE_API_KEYS: clientKey,
    MUSE_ADMIN_KEY: adminKey,
    MUSE_DATA_DIR: dir,
    MUSE_ACCOUNTS_FILE: join(dir, "accounts.json"),
    MUSE_REQUESTS_LOG_FILE: join(dir, "requests.jsonl"),
    MUSE_THREAD_CACHE_FILE: join(dir, "threads.json"),
    MUSE_SESSION_USAGE_FILE: join(dir, "usage.json"),
    MUSE_MEDIA_DIR: join(dir, "media"),
    MUSE_COOKIE_FILE: join(dir, "no-cookie.txt"),
    MUSE_WEB_SEARCH_SPACE: "muse-gateway-public",
    MUSE_WEB_SEARCH_ACTION: "webSearch",
    MUSE_WEB_SEARCH_ACCOUNTS: JSON.stringify({
        "acc-2": { space: "backup-space", action: "backupSearch" },
    }),
    MUSE_WEB_SEARCH_CACHE_TTL_MS: "60000",
    MUSE_WEB_SEARCH_CACHE_MAX: "20",
});

const rawSearch = {
    content: {
        summary: "Found 2 result(s).",
        vertical: "",
        results: [
            {
                title: "First result",
                url: "https://example.com/one",
                source: "example.com",
                snippet: "First snippet",
            },
            {
                title: "Second result",
                url: "https://example.com/two",
                source: "example.com",
                snippet: "Second snippet",
            },
        ],
        sources: ["MASE"],
    },
    summary: {
        content: "raw summary",
        count: 2,
        format: "text",
        ok: true,
        status: "ok",
        tool: "web_search",
        top: [
            {
                domain: "example.com",
                excerpt: "First excerpt",
                favicon_url: "https://example.com/favicon.ico",
                rank: 1,
                title: "First result",
                url: "https://example.com/one",
            },
            {
                domain: "example.com",
                excerpt: "Second excerpt",
                favicon_url: "https://example.com/favicon.ico",
                rank: 2,
                title: "Second result",
                url: "https://example.com/two",
            },
        ],
    },
    metadata: { search_engines: ["MASE"], sources: ["MASE"] },
    search_engines: ["MASE"],
};
const rawWeather = {
    content: {
        location: "Jakarta",
        summary: "Sunny 31C",
        conditions: { temperature: 31, unit: "C" },
        sources: ["weather.example"],
    },
    summary: { ok: true, tool: "weather" },
    metadata: { search_engines: ["MASE"] },
    search_engines: ["MASE"],
};

let server;
try {
    const { pool } = await import("../../src/accounts/service.mjs");
    const { handleRequest } = await import("../../src/api/router.mjs");

    const calls = [];
    const states = {
        "acc-1": { fail: false, missing: false, runChatCalls: [] },
        "acc-2": { fail: false, missing: false, runChatCalls: [] },
        "acc-3": { fail: false, missing: true, runChatCalls: [] },
    };
    function makeAccount(id, label, connected) {
        return {
            id,
            label,
            enabled: true,
            cookie: "fixture-" + id,
            close() {},
            connected,
            runChat: async (options) => {
                states[id].runChatCalls.push(options.prompt);
                states[id].missing = false;
                return { text: "built", session_id: options.session_id };
            },
            exclusive: (run) => run(),
            connect: async () => ({
                async request(options) {
                    calls.push({ accountId: id, ...options });
                    const state = states[id];
                    if (state.fail) throw Error("ws error");
                    let body;
                    if (options.method === "GET" && options.path === "/spaces-actions") {
                        body = {
                            ok: true,
                            result: {
                                invocations: [
                                    { invocation_id: "1", space_slug: "muse-gateway-public", action: "websearch", status: "succeeded" },
                                    { invocation_id: "2", space_slug: "other-space", action: "websearch", status: "succeeded" },
                                    { invocation_id: "3", space_slug: "muse-gateway-public", action: "ping", status: "succeeded" },
                                    { invocation_id: "4", space_slug: "muse-gateway-public", action: "websearch", status: "failed" },
                                ],
                            },
                        };
                    } else if (options.method === "GET" && options.path.startsWith("/spaces/v2/")) {
                        if (state.missing)
                            return {
                                status: 404,
                                body: Buffer.from(JSON.stringify({ ok: false, error: { code: "space_unavailable", message: "space source directory was not found" } })),
                            };
                        return {
                            status: 200,
                            body: Buffer.from(JSON.stringify({ ok: true, data: { slug: options.path.split("/")[3] } })),
                        };
                    } else if (options.method === "POST" && options.path.startsWith("/spaces/v2/")) {
                        const parsed = JSON.parse(options.body);
                        if (state.missing)
                            return {
                                status: 404,
                                body: Buffer.from(JSON.stringify({ ok: false, error: { code: "space_unavailable", message: "space source directory was not found" } })),
                            };
                        if (parsed.action === "fail")
                            return {
                                status: 403,
                                body: Buffer.from(JSON.stringify({ ok: false, error: { code: "forbidden", message: "Only the Space owner can run this." } })),
                            };
                        if ((parsed.action === "webSearch" || parsed.action === "backupSearch") && !parsed.args?.query)
                            return {
                                status: 422,
                                body: Buffer.from(JSON.stringify({ error: "invalid args: query is required" })),
                            };
                        if (parsed.action === "webSearch" || parsed.action === "backupSearch") {
                            if (parsed.args?.query === "dedupe query")
                                await new Promise((resolve) => setTimeout(resolve, 40));
                            if (parsed.args?.vertical === "weather")
                                return {
                                    status: 200,
                                    body: Buffer.from(JSON.stringify({ data: { ok: true, rawJson: JSON.stringify(rawWeather) } })),
                                };
                            return {
                                status: 200,
                                body: Buffer.from(JSON.stringify({ data: { ok: true, rawJson: JSON.stringify(rawSearch) } })),
                            };
                        }
                        if (parsed.action === "webSearchRaw")
                            return {
                                status: 200,
                                body: Buffer.from(JSON.stringify({ data: rawSearch })),
                            };
                        body = { data: { echo: parsed.args } };
                    } else {
                        return { status: 404, body: Buffer.from(JSON.stringify({ error: { code: "not_found", message: "missing" } })) };
                    }
                    return { status: 200, body: Buffer.from(JSON.stringify(body)) };
                },
            }),
        };
    }
    pool.accounts = [
        makeAccount("acc-1", "Primary", true),
        makeAccount("acc-2", "Backup", false),
    ];

    server = http.createServer(handleRequest).listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    const adminHeaders = { Authorization: "Bearer " + adminKey };
    const clientHeaders = { Authorization: "Bearer " + clientKey };

    async function parse(response) {
        return { status: response.status, body: await response.json() };
    }
    async function getAdmin(query, headers = adminHeaders) {
        return parse(await fetch(`${base}/admin/spaces/actions?${new URLSearchParams(query)}`, { headers }));
    }
    async function postAdmin(body, headers = adminHeaders) {
        return parse(await fetch(`${base}/admin/spaces/actions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...headers },
            body: JSON.stringify(body),
        }));
    }
    async function webSearch(body, headers = clientHeaders) {
        return parse(await fetch(`${base}/v1/tools/web-search`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...headers },
            body: JSON.stringify(body),
        }));
    }
    const queryCalls = (query) =>
        calls.filter((item) => {
            if (item.method !== "POST" || !item.path.startsWith("/spaces/v2/")) return false;
            try {
                return JSON.parse(item.body).args?.query === query;
            } catch {
                return false;
            }
        }).length;

    assert.equal((await getAdmin({}, {})).status, 401);
    assert.equal((await postAdmin({}, {})).status, 401);
    assert.equal((await getAdmin({}, clientHeaders)).status, 401);
    assert.equal((await postAdmin({}, clientHeaders)).status, 401);

    let r = await getAdmin({ slug: "muse-gateway-public", action: "webSearch", limit: "1" });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.account, "Primary");
    assert.deepEqual(r.body.invocations.map((item) => item.invocation_id), ["1"]);
    assert.equal(calls.at(-1).method, "GET");
    assert.equal(calls.at(-1).path, "/spaces-actions");

    r = await postAdmin({ slug: "muse-gateway-public", action: "ping", args: { a: 1 }, account: "acc-1" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
        ok: true,
        status: 200,
        account: "Primary",
        slug: "muse-gateway-public",
        action: "ping",
        response: { data: { echo: { a: 1 } } },
    });
    assert.equal(calls.at(-1).path, "/spaces/v2/muse-gateway-public/actions");
    assert.equal(calls.at(-1).headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(calls.at(-1).body), { action: "ping", args: { a: 1 } });

    r = await postAdmin({ slug: "../bad", action: "ping" });
    assert.equal(r.status, 400);
    r = await postAdmin({ slug: "muse-gateway-public", action: "ping", args: [] });
    assert.equal(r.status, 400);
    r = await postAdmin({ slug: "muse-gateway-public", action: "fail" });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "forbidden");
    assert.match(r.body.error.message, /Space owner/);

    r = await webSearch({ query: "Meta Muse" }, {});
    assert.equal(r.status, 401);
    r = await webSearch({ query: "" });
    assert.equal(r.status, 400);
    r = await webSearch({ query: "x".repeat(501) });
    assert.equal(r.status, 400);
    r = await webSearch({ query: "Meta Muse", vertical: "video" });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, "invalid_vertical");
    r = await webSearch({ query: "Meta Muse", options: { unknown: true } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, "invalid_options");
    r = await webSearch({ query: "Meta Muse", options: { interval: "2d" } });
    assert.equal(r.status, 400);
    r = await webSearch({ query: "Meta Muse", options: { hourly_hours: 49 } });
    assert.equal(r.status, 400);

    r = await webSearch({ query: "Meta Muse default" });
    assert.equal(r.status, 200);
    assert.equal(r.body.object, "web_search.result");
    assert.equal(r.body.query, "Meta Muse default");
    assert.equal(r.body.vertical, "web_search");
    assert.equal(r.body.space, "muse-gateway-public");
    assert.equal(r.body.action, "webSearch");
    assert.equal(r.body.account, "Primary");
    assert.equal(r.body.engine, "MASE");
    assert.equal(r.body.summary, "Found 2 result(s).");
    assert.equal(r.body.cached, false);
    assert.equal(r.body.deduped, false);
    assert.deepEqual(r.body.results, [
        {
            title: "First result",
            url: "https://example.com/one",
            source: "example.com",
            snippet: "First snippet",
        },
        {
            title: "Second result",
            url: "https://example.com/two",
            source: "example.com",
            snippet: "Second snippet",
        },
    ]);
    assert.deepEqual(r.body.sources, ["MASE"]);
    assert.deepEqual(r.body.metadata, rawSearch.metadata);
    assert.equal("raw" in r.body, false);
    assert.equal("content" in r.body, false);
    assert.equal(calls.at(-1).path, "/spaces/v2/muse-gateway-public/actions");
    assert.deepEqual(JSON.parse(calls.at(-1).body), {
        action: "webSearch",
        args: { query: "Meta Muse default" },
    });

    r = await webSearch({ query: "Meta Muse raw", limit: 1, raw: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.results.length, 1);
    assert.deepEqual(r.body.raw, rawSearch);

    r = await webSearch({ query: "Meta Muse other action", action: "webSearchRaw", slug: "other-space" });
    assert.equal(r.status, 200);
    assert.equal(r.body.space, "other-space");
    assert.equal(calls.at(-1).path, "/spaces/v2/other-space/actions");

    r = await webSearch({
        query: "Jakarta weather",
        vertical: "weather",
        options: {
            hourly_hours: 12,
            language_code: "en",
            location: { timezone: "Asia/Jakarta", lat: -6.2, lon: 106.8 },
        },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.vertical, "weather");
    assert.equal(r.body.summary, "Sunny 31C");
    assert.deepEqual(r.body.content, rawWeather.content);
    assert.deepEqual(JSON.parse(calls.at(-1).body), {
        action: "webSearch",
        args: {
            query: "Jakarta weather",
            vertical: "weather",
            options: {
                language_code: "en",
                hourly_hours: 12,
                location: { timezone: "Asia/Jakarta", lat: -6.2, lon: 106.8 },
            },
        },
    });

    r = await webSearch({ query: "Meta Muse cached" });
    assert.equal(r.status, 200);
    assert.equal(r.body.cached, false);
    const cachedBefore = queryCalls("Meta Muse cached");
    r = await webSearch({ query: "Meta Muse cached" });
    assert.equal(r.status, 200);
    assert.equal(r.body.cached, true);
    assert.equal(queryCalls("Meta Muse cached"), cachedBefore);
    const accounts = pool.accounts.map(({ id, label, cookie }) => ({ id, label, cookie }));
    pool.syncAccounts([{ ...accounts[0], enabled: false }, accounts[1]]);
    r = await webSearch({ query: "Meta Muse cached" });
    assert.equal(r.body.cached, false);
    assert.equal(r.body.account, "Backup");
    pool.syncAccounts(accounts);
    r = await webSearch({ query: "Meta Muse cached" });
    assert.equal(r.body.cached, false);
    assert.equal(r.body.account, "Primary");

    const [dedupeA, dedupeB] = await Promise.all([
        webSearch({ query: "dedupe query" }),
        webSearch({ query: "dedupe query" }),
    ]);
    assert.equal(dedupeA.status, 200);
    assert.equal(dedupeB.status, 200);
    assert.equal(queryCalls("dedupe query"), 1);
    assert.equal(dedupeA.body.deduped || dedupeB.body.deduped, true);

    states["acc-1"].fail = true;
    r = await webSearch({ query: "Meta Muse failover" });
    assert.equal(r.status, 200);
    assert.equal(r.body.account, "Backup");
    assert.equal(r.body.space, "backup-space");
    assert.equal(r.body.action, "backupSearch");
    assert.equal(r.body.results.length, 2);
    assert.equal(calls.at(-1).path, "/spaces/v2/backup-space/actions");
    assert.deepEqual(JSON.parse(calls.at(-1).body).action, "backupSearch");
    states["acc-1"].fail = false;

    r = await webSearch({ query: "Meta Muse explicit", account: "acc-2", limit: 1 });
    assert.equal(r.status, 200);
    assert.equal(r.body.account, "Backup");
    assert.equal(r.body.space, "backup-space");
    assert.equal(r.body.action, "backupSearch");
    assert.equal(calls.at(-1).accountId, "acc-2");
    r = await webSearch({ query: "Meta Muse missing account", account: "missing" });
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "account_not_found");

    states["acc-1"].fail = true;
    states["acc-2"].fail = true;
    r = await webSearch({ query: "Meta Muse all fail" });
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, "web_search_failed");
    assert.match(r.body.error.message, /2 account/);
    states["acc-1"].fail = false;
    states["acc-2"].fail = false;

    pool.accounts.push(makeAccount("acc-3", "Fresh", false));
    r = await webSearch({ query: "Meta Muse auto provision", account: "acc-3" });
    assert.equal(r.status, 200);
    assert.equal(r.body.account, "Fresh");
    assert.equal(r.body.space, "muse-gateway-public");
    assert.equal(r.body.action, "webSearch");
    assert.equal(states["acc-3"].missing, false);
    assert.equal(states["acc-3"].runChatCalls.length, 1);
    assert.match(states["acc-3"].runChatCalls[0], /Muse Gateway Public/);
    assert.match(states["acc-3"].runChatCalls[0], /webSearch/);

    states["acc-3"].missing = true;
    states["acc-3"].runChatCalls = [];
    r = await postAdmin({
        slug: "muse-gateway-public",
        action: "webSearch",
        args: { query: "Admin auto provision" },
        account: "acc-3",
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.account, "Fresh");
    assert.equal(states["acc-3"].missing, false);
    assert.equal(states["acc-3"].runChatCalls.length, 1);

    states["acc-3"].missing = true;
    states["acc-3"].runChatCalls = [];
    r = await webSearch({
        query: "Explicit target auto provision",
        account: "acc-3",
        slug: "muse-gateway-public",
        action: "webSearch",
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.account, "Fresh");
    assert.equal(states["acc-3"].missing, false);
    assert.equal(states["acc-3"].runChatCalls.length, 1);

    console.log("Space action and web search checks passed.");
} finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rm(dir, { recursive: true, force: true });
}
