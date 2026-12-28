import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "muse-proxy-test-"));
process.env.MUSE_DATA_DIR = dir;
process.env.MUSE_PROXY_URI = "http://env.example:8080";
const {
    buildXrayConfig, proxyStatus, setProxyConfig, selectProxyConfig, clearProxyConfig,
    deleteProxyConfig, ensureProxy, shutdownProxy,
    testProxyConnection,
} = await import("../../src/net/proxy.mjs");
const { xrayAssetFor } = await import("../../src/net/xray-download.mjs");

assert.deepEqual(xrayAssetFor("win32", "x64"), {
    asset: "Xray-windows-64.zip",
    binaryName: "xray.exe",
});
assert.deepEqual(xrayAssetFor("linux", "arm64"), {
    asset: "Xray-linux-arm64-v8a.zip",
    binaryName: "xray",
});
assert.deepEqual(xrayAssetFor("darwin", "arm64"), {
    asset: "Xray-macos-arm64-v8a.zip",
    binaryName: "xray",
});
assert.throws(() => xrayAssetFor("plan9", "mips"), /not supported/);

const vlessReality =
    "vless://11111111-2222-3333-4444-555555555555@example.com:443?type=tcp&security=reality&sni=www.example.com&fp=chrome&pbk=abc123&sid=deadbeef&spx=%2F&flow=xtls-rprx-vision#test";
const reality = buildXrayConfig(vlessReality, 1080);
assert.equal(reality.inbounds[0].protocol, "socks");
assert.equal(reality.inbounds[0].port, 1080);
assert.equal(reality.outbounds[0].protocol, "vless");
const rv = reality.outbounds[0];
assert.equal(rv.settings.address, "example.com");
assert.equal(rv.settings.port, 443);
assert.equal(rv.settings.id, "11111111-2222-3333-4444-555555555555");
assert.equal(rv.settings.flow, "xtls-rprx-vision");
assert.equal(rv.streamSettings.network, "tcp");
assert.equal(rv.streamSettings.security, "reality");
assert.equal(rv.streamSettings.realitySettings.serverName, "www.example.com");
assert.equal(rv.streamSettings.realitySettings.publicKey, "abc123");
assert.equal(rv.streamSettings.realitySettings.shortId, "deadbeef");
assert.equal(rv.streamSettings.realitySettings.fingerprint, "chrome");

const vlessWs =
    "vless://11111111-2222-3333-4444-555555555555@example.com:8443?type=ws&security=tls&sni=cdn.example.com&path=%2Fws&host=cdn.example.com&alpn=h2,http/1.1#ws";
const ws = buildXrayConfig(vlessWs, 1081);
const wsv = ws.outbounds[0];
assert.equal(wsv.streamSettings.network, "ws");
assert.equal(wsv.streamSettings.security, "tls");
assert.equal(wsv.streamSettings.tlsSettings.serverName, "cdn.example.com");
assert.deepEqual(wsv.streamSettings.tlsSettings.alpn, ["h2", "http/1.1"]);
assert.equal(wsv.streamSettings.wsSettings.path, "/ws");
assert.equal(wsv.streamSettings.wsSettings.headers.Host, "cdn.example.com");

const vmessPayload = Buffer.from(
    JSON.stringify({
        v: "2",
        ps: "vmess-test",
        add: "vmess.example.net",
        port: 443,
        id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        aid: 0,
        scy: "auto",
        net: "ws",
        type: "none",
        host: "vmess.example.net",
        path: "/v",
        tls: "tls",
        sni: "vmess.example.net",
    }),
).toString("base64");
const vmess = buildXrayConfig(`vmess://${vmessPayload}`, 1082);
const mv = vmess.outbounds[0];
assert.equal(mv.protocol, "vmess");
assert.equal(mv.settings.address, "vmess.example.net");
assert.equal(mv.settings.id, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
assert.equal(mv.settings.security, "auto");
assert.equal(mv.streamSettings.network, "ws");
assert.equal(mv.streamSettings.security, "tls");
assert.equal(mv.streamSettings.wsSettings.path, "/v");

assert.throws(
    () => buildXrayConfig("trojan://x@example.com:443", 1080),
    /unsupported proxy scheme/,
);
console.log("Proxy URI and Xray config checks passed.");

try {
    const file = join(dir, "proxy.json");
    await writeFile(file, JSON.stringify({ uri: "http://legacy-user:legacy-secret@legacy.example:8080" }));
    const initial = await proxyStatus();
    assert.equal(initial.active_id, "legacy");
    assert.equal(initial.proxies.length, 2);
    assert.doesNotMatch(JSON.stringify(initial), /legacy-user|legacy-secret/);
    await Promise.all([
        setProxyConfig("http://first.example:8080", { activate: false }),
        setProxyConfig("socks5://second.example:1080", { activate: false }),
    ]);
    const saved = await proxyStatus();
    assert.equal(saved.active_id, "legacy");
    assert.equal(saved.proxies.length, 4);
    const target = saved.proxies.find(({ preview }) => preview.includes("second.example"));
    await assert.rejects(deleteProxyConfig("legacy"), { status: 409 });
    await assert.rejects(selectProxyConfig("missing"), { status: 404 });
    assert.equal((await selectProxyConfig(target.id)).changed, true);
    assert.equal((await ensureProxy()).host, "second.example");
    await deleteProxyConfig("legacy");
    await clearProxyConfig();
    assert.equal(await ensureProxy(), null);
    assert.equal((await proxyStatus()).proxies.length, 3);
    assert.equal(JSON.parse(await readFile(file, "utf8")).active_id, null);
    const originalFetch = globalThis.fetch;
    try {
        globalThis.fetch = async () => Response.json({ ip: "192.0.2.5", country: "Test Country" });
        const test = await testProxyConnection();
        assert.equal(test.direct, true);
        assert.equal(test.proxy.direct_test.ip, "192.0.2.5");
        globalThis.fetch = async () => new Response(null, { status: 503 });
        await assert.rejects(testProxyConnection, /HTTP 503/);
    } finally {
        globalThis.fetch = originalFetch;
    }
    const reloaded = await import("../../src/net/proxy.mjs?reload");
    assert.equal((await reloaded.proxyStatus()).active_id, null);
    assert.equal((await reloaded.proxyStatus()).direct_test.country, "Test Country");
    await reloaded.selectProxyConfig("env");
    assert.equal((await reloaded.ensureProxy()).host, "env.example");
    await reloaded.shutdownProxy();
} finally {
    await shutdownProxy();
    await rm(dir, { recursive: true, force: true });
}
console.log("Proxy migration, concurrent saves, selection, deletion and restart checks passed.");
