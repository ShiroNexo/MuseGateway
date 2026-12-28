// Local smoke test (no Muse network): spawns the gateway and checks HTTP behavior.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = 18699;
const KEY = "test-key";
const accountsDir = mkdtempSync(join(tmpdir(), "muse-smoke-"));
const accountsFile = join(accountsDir, "accounts.json");
const sandboxFixture = join(accountsDir, "smoke-project");
mkdirSync(sandboxFixture);
const child = spawn(process.execPath, [join(here, "..", "..", "src", "server.mjs")], {
    env: {
        ...process.env,
        MUSE_PORT: String(PORT),
        MUSE_HOST: "127.0.0.1",
        MUSE_API_KEY: KEY,
        MUSE_ADMIN_KEY: KEY,
        MUSE_ORIGIN: "http://127.0.0.1:1",
        MUSE_POOL_STRATEGY: "round_robin",
        MUSE_MAX_FAILOVER: "1",
        MUSE_COOKIE: "session=fake",
        MUSE_COOKIE_FILE: join(here, "no-such-cookie-file.txt"),
        MUSE_ACCOUNTS_FILE: accountsFile,
        MUSE_REQUESTS_LOG_FILE: join(accountsDir, "requests.jsonl"),
        MUSE_WARM_POOL: "0",
        MUSE_KEEPALIVE_MS: "0",
        MUSE_COOKIE_ENCRYPTION_KEY: "",
        MUSE_DATA_DIR: accountsDir,
        MUSE_SANDBOX_ROOT: sandboxFixture,
        MUSE_SANDBOX_ROOTS: sandboxFixture,
        MUSE_THREAD_CACHE_FILE: join(accountsDir, "thread-cache.json"),
        MUSE_SESSION_USAGE_FILE: join(accountsDir, "session-usage.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
});
let out = "";
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (out += d));

const base = `http://127.0.0.1:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUp() {
    for (let i = 0; i < 50; i++) {
        try {
            const r = await fetch(`${base}/healthz`);
            if (r.ok) return;
        } catch {}
        await wait(100);
    }
    throw Error(`server not up:\n${out}`);
}
const post = (path, body, key = KEY) =>
    fetch(base + path, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(body),
    });

try {
    await waitUp();
    let r = await fetch(`${base}/healthz`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);

    r = await fetch(`${base}/v1/models`);
    assert.equal(r.status, 401);
    r = await fetch(`${base}/v1/models`, {
        headers: { Authorization: `Bearer ${KEY}` },
    });
    assert.equal(r.status, 200);
    const models = await r.json();
    assert.equal(models.object, "list");
    assert.ok(models.data.some((m) => m.id === "muse-chat"));

    r = await fetch(`${base}/nope`);
    assert.equal(r.status, 404);
    r = await post("/v1/chat/completions", { messages: [] });
    assert.equal(r.status, 400);
    r = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${KEY}`,
            "Content-Type": "application/json",
        },
        body: "{",
    });
    assert.equal(r.status, 400);
    r = await post("/v1/images/generations", { prompt: "" });
    assert.equal(r.status, 400);
    r = await post("/v1/images/generations", { prompt: "x" });
    assert.equal(r.status, 502);
    r = await post("/v1/images/edits", {});
    assert.equal(r.status, 501);
    r = await fetch(`${base}/v1/media/nope.webp`);
    assert.equal(r.status, 404);
    r = await post("/v1/responses", { instructions: "Be brief" });
    assert.equal(r.status, 400);
    r = await post("/v1/responses", {});
    assert.equal(r.status, 400);
    r = await post("/v1/responses", {
        model: "muse-sandbox",
        input: "hi",
    });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, "sandbox_model_unsupported");
    r = await post("/v1/tools/web-search", { query: "test" }, null);
    assert.equal(r.status, 401);
    r = await post("/v1/tools/web-search", { query: "" });
    assert.equal(r.status, 400);

    // Admin
    r = await fetch(`${base}/admin/status`);
    assert.equal(r.status, 401);
    r = await fetch(`${base}/admin/status`, {
        headers: { Authorization: `Bearer ${KEY}` },
    });
    assert.equal(r.status, 200);
    const st = await r.json();
    assert.equal(st.accounts.length, 1);
    assert.equal(st.strategy, "round_robin");
    assert.equal(typeof st.spaces?.web_search?.configured, "boolean");
    r = await fetch(`${base}/admin/requests?limit=5`, {
        headers: { Authorization: `Bearer ${KEY}` },
    });
    assert.equal(r.status, 200);
    assert.ok((await r.json()).data.length > 0);
    r = await fetch(`${base}/admin/stats`, {
        headers: { Authorization: `Bearer ${KEY}` },
    });
    assert.equal(r.status, 200);
    assert.ok((await r.json()).total > 0);
    r = await fetch(`${base}/admin/quota`, {
        headers: { Authorization: `Bearer ${KEY}` },
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).object, "quota.estimate");

    const sandboxPost = (body, headers = {}) =>
        fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${KEY}`,
                "Content-Type": "application/json",
                ...headers,
            },
            body: JSON.stringify({
                model: "muse-sandbox",
                ...body,
            }),
        });
    const outside = join(accountsDir, "other-project");
    mkdirSync(outside);
    const linked = join(sandboxFixture, "linked");
    symlinkSync(outside, linked, process.platform === "win32" ? "junction" : "dir");
    const denied = await sandboxPost({
        sandbox_root: linked,
        messages: [{ role: "user", content: "test" }],
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, "sandbox_root_denied");
    for (const [body, headers, expectedStatus] of [
        [
            {
                user: "sandbox-new-1",
                messages: [{ role: "user", content: "one" }],
            },
            {},
            502,
        ],
        [
            {
                user: "sandbox-new-2",
                messages: [{ role: "user", content: "two" }],
            },
            {},
            502,
        ],
        [
            {
                user: "sandbox-shared",
                messages: [{ role: "user", content: "shared" }],
            },
            { "x-muse-sandbox-dir": "workspace/projects/shared" },
            502,
        ],
        [
            {
                user: "sandbox-explicit",
                session_id: "11111111-1111-4111-8111-111111111111",
                messages: [{ role: "user", content: "explicit" }],
            },
            {},
            502,
        ],
    ]) {
        const res = await sandboxPost(body, headers);
        assert.equal(res.status, expectedStatus);
    }
    await wait(150);
    r = await fetch(`${base}/admin/requests?limit=20`, {
        headers: { Authorization: `Bearer ${KEY}` },
    });
    const sbLogs = (await r.json()).data;
    const sbByUid = Object.fromEntries(
        sbLogs.filter((x) => x.sandbox?.remote_dir).map((x) => [x.uid, x]),
    );
    const sb1 = sbByUid["sandbox-new-1"]?.sandbox?.remote_dir;
    const sb2 = sbByUid["sandbox-new-2"]?.sandbox?.remote_dir;
    assert.match(
        sb1,
        /^workspace\/projects\/smoke-project\/[0-9a-f-]{36}$/,
    );
    assert.match(
        sb2,
        /^workspace\/projects\/smoke-project\/[0-9a-f-]{36}$/,
    );
    assert.notEqual(sb1, sb2);
    assert.equal(
        sbByUid["sandbox-shared"]?.sandbox?.remote_dir,
        "workspace/projects/shared",
    );
    assert.equal(
        sbByUid["sandbox-explicit"]?.sandbox?.remote_dir,
        "workspace/projects/smoke-project/11111111-1111-4111-8111-111111111111",
    );

    // Dashboard static shell & account management APIs
    r = await fetch(`${base}/dashboard`);
    assert.equal(r.status, 200);
    assert.match(
        r.headers.get("content-security-policy"),
        /default-src 'self'/,
    );
    assert.match(r.headers.get("content-security-policy"), /media-src 'self' blob:/);
    const dashboard = await r.text();
    assert.match(dashboard, /Admin sign-in/);
    assert.match(dashboard, /Gateway overview/);
    assert.match(dashboard, /id="otp-send"/);
    assert.doesNotMatch(dashboard, /id="tab-autocreate"/);
    assert.ok(dashboard.includes('rel="icon" href="/favicon.svg"'));
    r = await fetch(`${base}/favicon.svg`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/svg+xml");
    assert.match(await r.text(), /^<svg /);
    r = await fetch(`${base}/favicon.ico`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/x-icon");
    assert.deepEqual([...new Uint8Array(await r.arrayBuffer(), 0, 6)], [0, 0, 1, 0, 3, 0]);
    r = await fetch(`${base}/dashboard/app.js`);
    assert.equal(r.status, 200);
    r = await fetch(`${base}/dashboard/accounts-view.js`);
    assert.equal(r.status, 200);
    r = await fetch(`${base}/dashboard/spaces-view.js`);
    assert.equal(r.status, 200);
    r = await fetch(`${base}/dashboard/dashboard.css`);
    assert.equal(r.status, 200);
    r = await fetch(`${base}/dashboard/../cookie.txt`);
    assert.equal(r.status, 404);
    r = await fetch(`${base}/`, { redirect: "manual" });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/dashboard");

    r = await fetch(`${base}/admin/accounts`);
    assert.equal(r.status, 401);
    const adminHeaders = { Authorization: `Bearer ${KEY}` };
    for (const route of ["/admin/auth/otp/auto", "/admin/auth/otp/complete", "/admin/auth/gmail/start"]) {
        r = await fetch(base + route, {
            method: "POST", headers: { ...adminHeaders, "Content-Type": "application/json" }, body: "{}",
        });
        assert.equal(r.status, 404, route);
    }
    r = await fetch(`${base}/admin/accounts`, { headers: adminHeaders });
    assert.equal(r.status, 200);
    let accountRes = await r.json();
    assert.equal(accountRes.data.length, 1);
    assert.equal("cookie" in accountRes.data[0], false);
    assert.equal(JSON.stringify(accountRes).includes("session=fake"), false);
    assert.equal(accountRes.storage.mode, "legacy");

    r = await post("/admin/accounts", {
        label: "Invalid",
        cookie: "hatch_vml=abc",
        verify: false,
    });
    assert.equal(r.status, 400);
    r = await post("/admin/accounts", {
        label: "Smoke",
        cookie: "hatch_sess=abc",
        verify: false,
    });
    assert.equal(r.status, 201);
    const added = await r.json();
    assert.equal(added.account.label, "Smoke");
    assert.equal(added.verified, false);
    assert.equal(JSON.stringify(added).includes("hatch_sess=abc"), false);
    assert.match(readFileSync(accountsFile + ".muse-cookie.key", "utf8"), /^[a-f0-9]{64}\n$/);
    assert.ok(JSON.parse(readFileSync(accountsFile, "utf8")).accounts
        .every((account) => account.cookie.startsWith("enc:v1:")));
    const addedId = added.account.id;

    r = await fetch(`${base}/admin/accounts/${addedId}/diagnose`, {
        headers: adminHeaders,
    });
    assert.equal(r.status, 200);
    const diagnosis = await r.json();
    assert.equal(diagnosis.object, "account.diagnosis");
    assert.equal(diagnosis.account_id, addedId);
    assert.ok(Array.isArray(diagnosis.recommendations));
    assert.equal("cookie" in diagnosis.account, false);
    r = await fetch(`${base}/admin/accounts/${addedId}/diagnose`, {
        method: "POST",
        headers: adminHeaders,
    });
    assert.equal(r.status, 200);
    const probe = await r.json();
    assert.equal(probe.object, "account.diagnosis");
    assert.equal(probe.probe.ok, false);
    assert.equal(probe.probe.stage, "pair");

    r = await fetch(`${base}/admin/accounts/${addedId}`, {
        method: "PATCH",
        headers: { ...adminHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false, label: "Smoke Renamed" }),
    });
    assert.equal(r.status, 200);
    const updated = await r.json();
    assert.equal(updated.account.enabled, false);
    assert.equal(updated.account.label, "Smoke Renamed");

    r = await post("/admin/accounts/bulk", {
        verify: false,
        items: [
            { label: "Bulk One", cookie: "hatch_sess=b1; hatch_vml=b2" },
            { label: "Bulk Bad", cookie: "no-cookie" },
        ],
    });
    assert.equal(r.status, 200);
    const bulk = await r.json();
    assert.equal(bulk.added.length, 1);
    assert.equal(bulk.errors.length, 1);
    const bulkId = bulk.added[0].id;
    r = await fetch(`${base}/admin/accounts/${bulkId}`, {
        method: "DELETE",
        headers: adminHeaders,
    });
    assert.equal(r.status, 200);
    r = await fetch(`${base}/admin/accounts/${addedId}`, {
        method: "DELETE",
        headers: adminHeaders,
    });
    assert.equal(r.status, 200);
    r = await fetch(`${base}/admin/accounts`, { headers: adminHeaders });
    accountRes = await r.json();
    assert.equal(accountRes.data.length, 1);
    assert.equal(accountRes.storage.mode, "managed");

    // Chat: pairing fails fast because MUSE_ORIGIN is unreachable -> 502 with OpenAI error body
    r = await post("/v1/chat/completions", {
        model: "muse-chat",
        messages: [{ role: "user", content: "hi" }],
    });
    let bodyText = await r.text();
    assert.equal(r.status, 502, bodyText);
    assert.equal(JSON.parse(bodyText).error.type, "upstream_error");
    // Responses non-stream same
    r = await post("/v1/responses", { model: "muse-chat", input: "hi" });
    assert.equal(r.status, 502, await r.text());
    // Streaming: HTTP 200 SSE with an error event then [DONE]
    r = await post("/v1/chat/completions", {
        model: "muse-chat",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
    });
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /data: \{.*"error"/);
    assert.match(text, /data: \[DONE\]/);
    // Responses streaming: error event
    r = await post("/v1/responses", {
        model: "muse-chat",
        input: "hi",
        stream: true,
    });
    assert.equal(r.status, 200);
    const rtext = await r.text();
    assert.match(rtext, /event: error/);
    assert.match(rtext, /event: response\.failed/);

    r = await fetch(`${base}/readyz`);
    assert.equal(r.status, 503);

    console.log("smoke ok");
} catch (e) {
    console.error(e);
    console.error(out);
    process.exitCode = 1;
} finally {
    child.kill();
    rmSync(accountsDir, { recursive: true, force: true });
}
