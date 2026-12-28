import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "muse-remote-"));
const localKey = "local-fixture";
const key = "remote-fixture-key-123456789012345";
const origin = "http://client.example";
Object.assign(process.env, {
    MUSE_API_KEYS: localKey, MUSE_ADMIN_KEY: "admin-fixture",
    MUSE_DATA_DIR: dir, MUSE_MEDIA_DIR: dir, MUSE_ACCOUNTS_FILE: join(dir, "accounts.json"),
    MUSE_REQUESTS_LOG_FILE: join(dir, "requests.jsonl"), MUSE_COOKIE: "", MUSE_COOKIES: "",
    MUSE_COOKIE_FILE: join(dir, "none"),
});
const { remoteConfig, createRemotePolicy } = await import("../../src/api/remote.mjs");
const { handleRequest } = await import("../../src/api/router.mjs");
const { flushRequestLogs } = await import("../../src/api/request-log.mjs");
const env = { ...process.env, MUSE_REMOTE_ENABLED: "1", MUSE_REMOTE_IPS: "127.0.0.2",
    MUSE_REMOTE_API_KEYS: key, MUSE_REMOTE_BASE: "http://gateway.example:18611",
    MUSE_REMOTE_ORIGINS: origin };
assert.throws(() => remoteConfig({ ...env, MUSE_REMOTE_API_KEYS: localKey }));
assert.throws(() => remoteConfig({ ...env, MUSE_REMOTE_IPS: "invalid" }));
const defaults = remoteConfig({ MUSE_REMOTE_ENABLED: "1" });
assert.equal(defaults.host, "0.0.0.0");
assert.equal(defaults.port, 18611);
assert.deepEqual(defaults.keys, [localKey]);
assert.equal(defaults.allowedIPs.size, 0);
assert.equal(defaults.base, undefined);
const config = remoteConfig(env);
const policy = createRemotePolicy(config);
let listenerPolicy = policy;
const server = createServer((req, res) => handleRequest(req, res, listenerPolicy));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port;
async function request(path, expected, { token = key, headers, method, body } = {}) {
    const response = await fetch(base + path, {
        method, headers: { ...(token && { Authorization: "Bearer " + token }), ...headers },
        body: JSON.stringify(body),
    });
    await response.arrayBuffer();
    assert.equal(response.status, expected, path);
    return response.headers;
}

try {
    await request("/v1/models", 403, { headers: { "X-Forwarded-For": "127.0.0.2" } });
    config.allowedIPs.add("127.0.0.1");
    await request("/admin/status", 404, { token: "admin-fixture" });
    await request("/dashboard", 404);
    await request("/healthz", 404);
    await request("/v1/models", 401, { token: localKey });
    await request("/v1/models", 403, { headers: { Origin: "https://other.example" } });
    const cors = await request("/v1/models", 204, {
        token: "", method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
    });
    assert.equal(cors.get("access-control-allow-origin"), origin);
    assert.equal((await request("/v1/models", 200)).get("access-control-allow-origin"), null);
    await request("/v1/chat/completions", 403, { method: "POST", body: { model: "muse-sandbox" } });
    await request("/v1/chat/completions", 400, { method: "POST", body: { session: "explicit" } });
    await request("/v1/tools/web-search", 403, { method: "POST", body: { query: "test", slug: "other" } });
    await request("/v1/images/generations", 400, { method: "POST", body: { async: true } });

    const name = "img_" + "1".repeat(24) + ".png";
    await writeFile(join(dir, name), "fixture");
    const url = new URL(policy.mediaUrl(name, { remoteOrigin: config.base }));
    assert.equal(url.origin, config.base);
    await request(url.pathname, 404, { token: "" });
    await request(url.pathname + url.search.replace(/sig=./, "sig=z"), 404, { token: "" });
    await request(url.pathname + url.search.replace(/expires=\d+/, "expires=1000000000"), 404, { token: "" });
    const media = await request(url.pathname + url.search, 200, { token: "" });
    assert.equal(media.get("cache-control"), "private, no-store");

    // Five authenticated requests have used the key quota so far.
    for (let i = 0; i < 55; i++) await request("/v1/models", 200);
    assert.equal((await request("/v1/models", 429)).get("retry-after"), "60");

    listenerPolicy = createRemotePolicy(defaults);
    await request("/v1/audio/voices", 401, { token: "" });
    await request("/v1/audio/speech", 401, { token: "", method: "POST", body: {} });
    await request("/v1/audio/voices?account=missing", 404, { token: localKey });
    await request("/v1/audio/speech", 400, {
        token: localKey, method: "POST", body: "invalid JSON body shape",
        headers: { "Content-Type": "application/json" },
    });
    await request("/v1/audio/transcriptions", 404, { token: localKey, method: "POST", body: {} });
    const headers = await request("/v1/models", 200, {
        token: localKey, headers: { Origin: base, "X-Forwarded-Host": "ignored.example" },
    });
    assert.equal(headers.get("access-control-allow-origin"), base);
    const { requestOwner } = await import("../../src/api/auth.mjs");
    const owner = { headers: { authorization: "Bearer " + localKey } };
    assert.notEqual(requestOwner(owner), requestOwner({ ...owner, remoteSharedKey: true }));
    console.log("Remote routing, IPs, keys, rate limits, CORS and media verified.");
} finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await flushRequestLogs();
    await rm(dir, { recursive: true, force: true });
}
