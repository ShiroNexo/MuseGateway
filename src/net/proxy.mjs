import net from "node:net";
import tls from "node:tls";
import { randomBytes, createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { DATA_DIR } from "../config/settings.mjs";
import {
    managedXrayInfo,
    resolveManagedXray,
} from "./xray-download.mjs";

const HAVE_PROXY_ERROR = "outbound proxy configuration error";
const PROXY_FILE = join(DATA_DIR, "proxy.json");
let savedConfig;
let savedLoaded = false;
let savedLoad = null;
let pendingChange = Promise.resolve();

function envUri() {
    return String(
        process.env.MUSE_PROXY_URI ??
            process.env.MUSE_PROXY_URL ??
            process.env.MUSE_VLESS_URL ??
            process.env.MUSE_VMESS_URL ??
            "",
    ).trim();
}

async function loadSavedProxy() {
    if (savedLoaded) return;
    if (!savedLoad) {
        savedLoad = (async () => {
            try {
                const parsed = JSON.parse(await readFile(PROXY_FILE, "utf8"));
                if (parsed?.version === 2 && Array.isArray(parsed.proxies)) {
                    savedConfig = parsed;
                } else if (typeof parsed?.uri === "string") {
                    const uri = parsed.uri.trim();
                    savedConfig = {
                        version: 2,
                        active_id: uri ? "legacy" : null,
                        proxies: uri ? [{ id: "legacy", uri }] : [],
                    };
                } else throw Error("Unsupported proxy configuration");
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
                savedConfig = { version: 2, active_id: envUri() ? "env" : null, proxies: [] };
            }
            savedLoaded = true;
        })().finally(() => {
            savedLoad = null;
        });
    }
    return savedLoad;
}

function uriFor(config) {
    if (config.active_id === "env") return envUri();
    return config.proxies.find(({ id }) => id === config.active_id)?.uri ?? "";
}

async function activeUri() {
    await loadSavedProxy();
    return uriFor(savedConfig);
}

function simpleProxy(uri) {
    const u = new URL(uri);
    const scheme = u.protocol.replace(":", "").toLowerCase();
    const kind =
        scheme === "http" || scheme === "https"
            ? "http"
            : ["socks", "socks5", "socks5h"].includes(scheme)
              ? "socks5"
              : null;
    if (!kind) return null;
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const port = Number(u.port) || (kind === "http" ? 8080 : 1080);
    return {
        kind,
        host,
        port,
        username: u.username ? decodeURIComponent(u.username) : null,
        password: u.password ? decodeURIComponent(u.password) : null,
        source: "env",
    };
}

function parseQuery(uri) {
    const u = new URL(uri);
    const p = Object.fromEntries(u.searchParams.entries());
    return {
        url: u,
        uuid: decodeURIComponent(u.username),
        address: u.hostname.replace(/^\[|\]$/g, ""),
        port: Number(u.port) || 443,
        params: p,
    };
}

function normalizeNetwork(value) {
    const net = String(value || "tcp").toLowerCase();
    if (["ws", "websocket"].includes(net)) return "ws";
    if (["grpc", "gun"].includes(net)) return "grpc";
    if (["http", "h2"].includes(net)) return "http";
    if (["httpupgrade", "http-upgrade"].includes(net)) return "httpupgrade";
    if (["xhttp", "splithttp", "split-http"].includes(net)) return "xhttp";
    return "tcp";
}

function streamSettingsFor({
    network,
    security,
    address,
    host,
    path,
    sni,
    fp,
    alpn,
    flow,
    serviceName,
    mode,
    pbk,
    sid,
    spx,
    headerType,
}) {
    const stream = { network, security: security || "none" };
    if (stream.security === "tls") {
        stream.tlsSettings = {
            serverName: sni || host || address,
            fingerprint: fp || "chrome",
            ...(alpn ? { alpn: alpn.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
        };
    } else if (stream.security === "reality") {
        stream.realitySettings = {
            serverName: sni || host || address,
            fingerprint: fp || "chrome",
            publicKey: pbk,
            shortId: sid || "",
            spiderX: spx || "/",
            ...(flow ? { flow } : {}),
        };
    }
    if (network === "ws") {
        stream.wsSettings = {
            path: path || "/",
            ...(host ? { headers: { Host: host } } : {}),
        };
    } else if (network === "grpc") {
        stream.grpcSettings = {
            serviceName: serviceName || path || "",
            ...(mode === "multi" ? { multiMode: true } : {}),
        };
    } else if (network === "http") {
        stream.httpSettings = {
            path: path || "/",
            ...(host ? { host: [host] } : {}),
        };
    } else if (network === "httpupgrade") {
        stream.httpupgradeSettings = {
            path: path || "/",
            ...(host ? { host } : {}),
        };
    } else if (network === "xhttp") {
        stream.xhttpSettings = {
            path: path || "/",
            ...(host ? { host } : {}),
            mode: mode || "auto",
        };
    } else if (network === "tcp" && headerType === "http") {
        stream.tcpSettings = {
            header: {
                type: "http",
                request: {
                    path: [path || "/"],
                    headers: host ? { Host: [host] } : {},
                },
            },
        };
    }
    return stream;
}

export function buildXrayConfig(uri, socksPort) {
    const scheme = uri.slice(0, uri.indexOf(":")).toLowerCase();
    let outbound;
    if (scheme === "vless") {
        const { uuid, address, port, params: p } = parseQuery(uri);
        const network = normalizeNetwork(p.type);
        const security = ["tls", "reality"].includes(String(p.security).toLowerCase())
            ? String(p.security).toLowerCase()
            : "none";
        outbound = {
            protocol: "vless",
            settings: {
                address,
                port,
                id: uuid,
                encryption: "none",
                ...(p.flow ? { flow: p.flow } : {}),
            },
            streamSettings: streamSettingsFor({
                network,
                security,
                address,
                host: p.host || "",
                path: p.path || "/",
                sni: p.sni || "",
                fp: p.fp || "",
                alpn: p.alpn || "",
                flow: p.flow || "",
                serviceName: p.serviceName || "",
                mode: p.mode || "",
                pbk: p.pbk || "",
                sid: p.sid || "",
                spx: p.spx || "",
                headerType: p.headerType || "",
            }),
        };
    } else if (scheme === "vmess") {
        const encoded = uri.slice("vmess://".length).split("#")[0].trim();
        const jsonText = Buffer.from(
            encoded.replace(/-/g, "+").replace(/_/g, "/"),
            "base64",
        ).toString("utf8");
        let v;
        try {
            v = JSON.parse(jsonText);
        } catch {
            throw Error("invalid vmess URI payload");
        }
        const address = String(v.add || "").trim();
        const port = Number(v.port);
        const id = String(v.id || "").trim();
        if (!address || !Number.isInteger(port) || port < 1 || port > 65535 || !id)
            throw Error("invalid vmess URI: missing address, port, or id");
        const network = normalizeNetwork(v.net);
        const security = String(v.tls || v.security || "").toLowerCase() === "tls"
            ? "tls"
            : "none";
        const host = String(v.host || "").trim();
        const path = String(v.path || "/").trim();
        outbound = {
            protocol: "vmess",
            settings: {
                address,
                port,
                id,
                alterId: Number(v.aid) || 0,
                security: String(v.scy || "auto"),
            },
            streamSettings: streamSettingsFor({
                network,
                security,
                address,
                host,
                path,
                sni: String(v.sni || ""),
                fp: String(v.fp || ""),
                alpn: String(v.alpn || ""),
                serviceName: path,
                headerType: String(v.type || ""),
                mode: "",
            }),
        };
    } else {
        throw Error(`unsupported proxy scheme: ${scheme}`);
    }
    return {
        log: { loglevel: "warning" },
        inbounds: [
            {
                listen: "127.0.0.1",
                port: socksPort,
                protocol: "socks",
                settings: { auth: "noauth", udp: false },
            },
        ],
        outbounds: [outbound],
    };
}

async function findXray() {
    if (process.env.MUSE_XRAY_PATH) {
        const p = process.env.MUSE_XRAY_PATH.trim();
        if (existsSync(p)) return p;
        throw Error(`MUSE_XRAY_PATH does not exist: ${p}`);
    }
    const names = process.platform === "win32" ? ["xray.exe", "xray"] : ["xray"];
    for (const dir of String(process.env.PATH || "").split(delimiter)) {
        for (const name of names) {
            const p = join(dir, name);
            if (existsSync(p)) return p;
        }
    }
    const managed = await resolveManagedXray();
    if (managed) return managed;
    throw Error(
        "VLESS/VMess proxy needs an Xray core: set MUSE_XRAY_AUTO_DOWNLOAD=true to download the official build for this OS, or set MUSE_XRAY_PATH / put xray on PATH",
    );
}

function waitForTcp(port, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const attempt = () => {
            const socket = net.connect({ host: "127.0.0.1", port });
            const done = (ok, error) => {
                socket.removeAllListeners();
                socket.destroy();
                if (ok) resolve();
                else if (Date.now() >= deadline) reject(error);
                else setTimeout(attempt, 150).unref?.();
            };
            socket.once("connect", () => done(true));
            socket.once("error", (e) => done(false, e));
            socket.setTimeout(1000, () => done(false, Error("xray start timeout")));
        };
        attempt();
    });
}

async function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

async function startXray(uri) {
    const binary = await findXray();
    const port = await freePort();
    const dir = await mkdtemp(join(tmpdir(), "muse-gateway-xray-"));
    const configPath = join(dir, "config.json");
    await writeFile(configPath, JSON.stringify(buildXrayConfig(uri, port), null, 2), {
        mode: 0o600,
    });
    const child = spawn(binary, ["run", "-c", configPath], {
        stdio: "ignore",
        windowsHide: true,
    });
    const stopChild = () => {
        try { child.kill(); } catch {}
    };
    const cleanup = async () => {
        process.off("exit", stopChild);
        stopChild();
        await rm(dir, { recursive: true, force: true }).catch(() => {});
    };
    try {
        await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (error) => {
                if (settled) return;
                settled = true;
                if (error) reject(error);
                else resolve();
            };
            child.once("exit", (code) => finish(Error(`Xray stopped before opening its proxy port (exit ${code})`)));
            child.once("error", (e) =>
                finish(Error(`could not start xray: ${e.message}`)),
            );
            waitForTcp(port, 8000).then(
                () => finish(null),
                (e) => finish(Error(`xray proxy did not listen: ${e.message}`)),
            );
        });
    } catch (error) {
        await cleanup();
        throw error;
    }
    child.once("exit", () => {
        process.off("exit", stopChild);
        rm(dir, { recursive: true, force: true }).catch(() => {});
    });
    process.once("exit", stopChild);
    return {
        kind: "socks5",
        host: "127.0.0.1",
        port,
        username: null,
        password: null,
        source: "xray",
        cleanup,
    };
}

let proxyState;
let proxyInit;

async function createProxy(uri) {
    if (!uri) return null;
    const simple = simpleProxy(uri);
    if (simple) return simple;
    if (/^(vless|vmess):\/\//i.test(uri)) return startXray(uri);
    throw Error(`${HAVE_PROXY_ERROR}: use http://, socks5://, vless://, or vmess:// in MUSE_PROXY_URI`);
}

export async function ensureProxy() {
    if (proxyState !== undefined) return proxyState;
    if (!proxyInit) {
        proxyInit = (async () => {
            proxyState = await createProxy(await activeUri());
            return proxyState;
        })();
    }
    try {
        return await proxyInit;
    } catch (error) {
        proxyInit = null;
        throw error;
    }
}

export async function shutdownProxy() {
    await proxyInit?.catch(() => {});
    if (proxyState?.cleanup) await proxyState.cleanup();
    proxyState = undefined;
    proxyInit = null;
}

class SocketReader {
    constructor(socket) {
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this.error = null;
        this.ended = false;
        this.waiters = [];
        this.onData = (chunk) => {
            this.buffer = Buffer.concat([this.buffer, chunk]);
            this.wake();
        };
        this.onError = (error) => {
            this.error = error;
            this.wake();
        };
        this.onEnd = () => {
            this.ended = true;
            this.wake();
        };
        socket.on("data", this.onData);
        socket.once("error", this.onError);
        socket.once("close", this.onEnd);
        socket.once("end", this.onEnd);
    }
    wake() {
        const list = this.waiters;
        this.waiters = [];
        for (const resolve of list) resolve();
    }
    wait() {
        return new Promise((resolve) => {
            if (this.error || this.ended) resolve();
            else this.waiters.push(resolve);
        });
    }
    detach() {
        this.socket.off("data", this.onData);
        if (this.buffer.length) this.socket.unshift(this.buffer);
        this.buffer = Buffer.alloc(0);
        this.socket.pause?.();
        return this.socket;
    }
    async readExact(n) {
        while (this.buffer.length < n) {
            if (this.error) throw this.error;
            if (this.ended) throw Error("socket closed early");
            await this.wait();
        }
        const out = this.buffer.subarray(0, n);
        this.buffer = this.buffer.subarray(n);
        return out;
    }
    async readUntil(marker, maxBytes = 64 * 1024) {
        const needle = Buffer.isBuffer(marker) ? marker : Buffer.from(marker);
        for (;;) {
            const idx = this.buffer.indexOf(needle);
            if (idx >= 0) {
                const out = this.buffer.subarray(0, idx + needle.length);
                this.buffer = this.buffer.subarray(idx + needle.length);
                return out;
            }
            if (this.buffer.length > maxBytes)
                throw Error("proxy response header too large");
            if (this.error) throw this.error;
            if (this.ended) throw Error("socket closed before header completed");
            await this.wait();
        }
    }
}

function canTlsConnect(opts) {
    return new Promise((resolve, reject) => {
        const socket = tls.connect(opts);
        const timer = setTimeout(() => {
            socket.destroy();
            reject(Error("TLS connect timeout"));
        }, 15000);
        timer.unref?.();
        socket.once("secureConnect", () => {
            clearTimeout(timer);
            resolve(socket);
        });
        socket.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

async function connectRaw(host, port, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        const timer = setTimeout(() => {
            socket.destroy();
            reject(Error("proxy connect timeout"));
        }, timeoutMs);
        timer.unref?.();
        socket.once("connect", () => {
            clearTimeout(timer);
            resolve(socket);
        });
        socket.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function abortError(signal) {
    const reason = signal?.reason;
    if (reason instanceof Error) return reason;
    return Object.assign(Error("request aborted"), { name: "AbortError" });
}

async function dialThroughProxy(proxy, host, port, signal) {
    if (signal?.aborted) throw abortError(signal);
    const socket = await connectRaw(proxy.host, proxy.port);
    const onAbort = () => socket.destroy(abortError(signal));
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
        const reader = new SocketReader(socket);
        if (proxy.kind === "http") {
            const auth =
                proxy.username != null
                    ? `Proxy-Authorization: Basic ${Buffer.from(
                          `${proxy.username}:${proxy.password ?? ""}`,
                      ).toString("base64")}\r\n`
                    : "";
            socket.write(
                `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}Proxy-Connection: Keep-Alive\r\n\r\n`,
            );
            const head = (await reader.readUntil("\r\n\r\n")).toString("latin1");
            const status = Number(head.split(" ")[1]);
            if (status !== 200) throw Error(`HTTP proxy CONNECT failed: ${status}`);
        } else {
            const wantsAuth = proxy.username != null;
            socket.write(
                Buffer.from(wantsAuth ? [5, 2, 0, 2] : [5, 1, 0]),
            );
            const hello = await reader.readExact(2);
            if (hello[0] !== 5) throw Error("invalid SOCKS5 greeting");
            if (hello[1] === 2) {
                if (!wantsAuth) throw Error("SOCKS5 proxy requires authentication");
                const user = Buffer.from(proxy.username, "utf8");
                const pass = Buffer.from(proxy.password ?? "", "utf8");
                socket.write(
                    Buffer.concat([
                        Buffer.from([1, user.length]),
                        user,
                        Buffer.from([pass.length]),
                        pass,
                    ]),
                );
                const auth = await reader.readExact(2);
                if (auth[1] !== 0) throw Error("SOCKS5 authentication failed");
            } else if (hello[1] !== 0) {
                throw Error("SOCKS5 no acceptable auth method");
            }
            const name = Buffer.from(host, "utf8");
            const req = Buffer.alloc(5 + name.length + 2);
            req[0] = 5;
            req[1] = 1;
            req[2] = 0;
            req[3] = 3;
            req[4] = name.length;
            name.copy(req, 5);
            req.writeUInt16BE(port, 5 + name.length);
            socket.write(req);
            const head = await reader.readExact(4);
            if (head[1] !== 0)
                throw Error(`SOCKS5 CONNECT failed: ${head[1]}`);
            const atyp = head[3];
            if (atyp === 1) await reader.readExact(4);
            else if (atyp === 4) await reader.readExact(16);
            else if (atyp === 3) {
                const len = (await reader.readExact(1))[0];
                await reader.readExact(len);
            } else throw Error("invalid SOCKS5 address type");
            await reader.readExact(2);
        }
        signal?.removeEventListener("abort", onAbort);
        return reader.detach();
    } catch (error) {
        signal?.removeEventListener("abort", onAbort);
        socket.destroy();
        throw error;
    }
}

async function openTunnel(url, proxy, signal) {
    const isTls = url.protocol === "https:" || url.protocol === "wss:";
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(url.port) || (isTls ? 443 : 80);
    const raw = await dialThroughProxy(proxy, host, port, signal);
    if (!isTls) return raw;
    signal?.addEventListener("abort", () => raw.destroy(abortError(signal)), {
        once: true,
    });
    return await canTlsConnect({
        socket: raw,
        servername: net.isIP(host) ? undefined : host,
        ALPNProtocols: ["http/1.1"],
    });
}

class ProxyHeaders {
    constructor(rawHeaders) {
        this.map = new Map();
        this.setCookies = [];
        for (let i = 0; i < rawHeaders.length; i += 2) {
            const key = rawHeaders[i].toLowerCase();
            const value = rawHeaders[i + 1];
            if (key === "set-cookie") this.setCookies.push(value);
            const list = this.map.get(key) ?? [];
            list.push(value);
            this.map.set(key, list);
        }
    }
    get(name) {
        const list = this.map.get(String(name).toLowerCase());
        return list ? list.join(", ") : null;
    }
    has(name) {
        return this.map.has(String(name).toLowerCase());
    }
    getSetCookie() {
        return [...this.setCookies];
    }
    forEach(callback) {
        for (const [key, list] of this.map)
            for (const value of list) callback(value, key, this);
    }
    entries() {
        return [...this.map].flatMap(([key, list]) =>
            list.map((value) => [key, value]),
        )[Symbol.iterator]();
    }
}

class ProxyResponse {
    constructor(status, statusText, rawHeaders, body) {
        this.status = status;
        this.statusText = statusText;
        this.ok = status >= 200 && status < 300;
        this.headers = new ProxyHeaders(rawHeaders);
        this._body = Buffer.from(body);
        this.redirected = false;
        this.url = "";
    }
    async text() {
        return this._body.toString("utf8");
    }
    async json() {
        return JSON.parse(this._body.toString("utf8"));
    }
    async arrayBuffer() {
        return this._body.buffer.slice(
            this._body.byteOffset,
            this._body.byteOffset + this._body.byteLength,
        );
    }
    async bytes() {
        return new Uint8Array(this._body);
    }
}

function bodyBuffer(body) {
    if (body == null) return null;
    if (typeof body === "string") return Buffer.from(body);
    if (Buffer.isBuffer(body)) return body;
    if (body instanceof Uint8Array)
        return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (ArrayBuffer.isView(body))
        return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (body instanceof ArrayBuffer) return Buffer.from(body);
    throw Error("unsupported proxy request body type");
}

function headerObject(headers) {
    const out = {};
    if (!headers) return out;
    if (typeof headers.forEach === "function" && typeof headers.get === "function") {
        headers.forEach((value, key) => {
            out[key] = value;
        });
        return out;
    }
    for (const [key, value] of Object.entries(headers)) {
        if (value == null) continue;
        out[key] = Array.isArray(value) ? value.join(", ") : String(value);
    }
    return out;
}

async function readHttpResponse(reader) {
    const headBuffer = await reader.readUntil("\r\n\r\n");
    const lines = headBuffer.toString("latin1").split("\r\n");
    const statusLine = lines.shift();
    const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/.exec(statusLine);
    if (!m) throw Error("invalid HTTP proxy response");
    const status = Number(m[1]);
    const statusText = m[2];
    const rawHeaders = [];
    for (const line of lines) {
        if (!line) continue;
        const idx = line.indexOf(":");
        if (idx <= 0) continue;
        rawHeaders.push(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
    }
    const headers = new ProxyHeaders(rawHeaders);
    let body = Buffer.alloc(0);
    const transfer = (headers.get("transfer-encoding") || "").toLowerCase();
    const lengthHeader = headers.get("content-length");
    if (transfer.includes("chunked")) {
        const chunks = [];
        for (;;) {
            const line = (await reader.readUntil("\r\n")).toString("latin1");
            const size = parseInt(line.trim().split(";")[0], 16);
            if (!Number.isFinite(size)) throw Error("invalid chunked response");
            if (size === 0) {
                await reader.readUntil("\r\n").catch(() => {});
                break;
            }
            chunks.push(Buffer.from(await reader.readExact(size)));
            await reader.readExact(2);
        }
        body = Buffer.concat(chunks);
    } else if (lengthHeader != null && /^\d+$/.test(lengthHeader.trim())) {
        body = Buffer.from(await reader.readExact(Number(lengthHeader.trim())));
    } else {
        for (;;) {
            if (reader.buffer.length) {
                body = Buffer.concat([body, reader.buffer]);
                reader.buffer = Buffer.alloc(0);
            }
            if (reader.error) throw reader.error;
            if (reader.ended) break;
            await reader.wait();
        }
    }
    return new ProxyResponse(status, statusText, rawHeaders, body);
}

async function requestOnce(url, options, proxy) {
    const body = bodyBuffer(options.body);
    const headers = headerObject(options.headers);
    const method = String(options.method || "GET").toUpperCase();
    const hostHeader = url.host;
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "host"))
        headers.Host = hostHeader;
    if (body && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length"))
        headers["Content-Length"] = String(body.length);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "connection"))
        headers.Connection = "close";
    const socket = await openTunnel(url, proxy, options.signal);
    try {
        const reader = new SocketReader(socket);
        const head = [
            `${method} ${url.pathname}${url.search} HTTP/1.1`,
            ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
            "",
            "",
        ].join("\r\n");
        socket.write(head);
        if (body) socket.write(body);
        return await readHttpResponse(reader);
    } finally {
        socket.destroy();
    }
}

export async function proxyFetch(input, options = {}) {
    return fetchUsingProxy(input, options, await ensureProxy());
}

async function fetchUsingProxy(input, options, proxy) {
    if (!proxy) return fetch(input, options);
    const signal = options.signal;
    let url =
        typeof input === "string" || input instanceof URL
            ? new URL(String(input))
            : new URL(input.url);
    let method = String(options.method || "GET").toUpperCase();
    let body = options.body;
    const redirectMode = options.redirect ?? "follow";
    for (let redirects = 0; ; redirects++) {
        if (signal?.aborted) throw abortError(signal);
        const response = await requestOnce(url, { ...options, method, body }, proxy);
        const location = response.headers.get("location");
        if (
            [301, 302, 303, 307, 308].includes(response.status) &&
            location &&
            redirectMode !== "manual"
        ) {
            if (redirectMode === "error") throw Error("redirect not allowed");
            if (redirects >= 5) throw Error("too many redirects");
            const next = new URL(location, url);
            if (response.status === 303 || ([301, 302].includes(response.status) && method === "POST")) {
                method = "GET";
                body = undefined;
            }
            url = next;
            response.redirected = true;
            continue;
        }
        response.url = url.toString();
        return response;
    }
}

function websocketAccept(key) {
    return createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
}

function encodeWsFrame(data, opcode) {
    const payload =
        typeof data === "string"
            ? Buffer.from(data, "utf8")
            : Buffer.from(
                  data instanceof ArrayBuffer
                      ? new Uint8Array(data)
                      : Buffer.from(data),
              );
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
    else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = randomBytes(4);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    return Buffer.concat([header, mask, masked]);
}

class ProxiedWebSocket extends EventTarget {
    constructor(url) {
        super();
        this.url = url;
        this.binaryType = "arraybuffer";
        this.readyState = 0;
        this._socket = null;
        this._buffer = Buffer.alloc(0);
        this._fragments = [];
        this._fragOpcode = null;
        this._closed = false;
        this._connect().catch((error) => this._fail(error));
    }
    async _connect() {
        const proxy = await ensureProxy();
        const url = new URL(this.url);
        const socket = await openTunnel(url, proxy);
        this._socket = socket;
        const key = randomBytes(16).toString("base64");
        const path = `${url.pathname}${url.search}`;
        socket.write(
            [
                `GET ${path} HTTP/1.1`,
                `Host: ${url.host}`,
                "Upgrade: websocket",
                "Connection: Upgrade",
                `Sec-WebSocket-Key: ${key}`,
                "Sec-WebSocket-Version: 13",
                "Origin: https://muse.ai",
                "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
                "",
                "",
            ].join("\r\n"),
        );
        const reader = new SocketReader(socket);
        const head = (await reader.readUntil("\r\n\r\n")).toString("latin1");
        const lines = head.split("\r\n");
        const status = Number(lines[0].split(" ")[1]);
        if (status !== 101) throw Error(`ws upgrade failed: HTTP ${status}`);
        const accept = lines
            .find((line) => line.toLowerCase().startsWith("sec-websocket-accept:"))
            ?.split(":")[1]
            ?.trim();
        if (accept !== websocketAccept(key))
            throw Error("ws upgrade failed: bad Sec-WebSocket-Accept");
        const leftover = reader.buffer;
        socket.off("data", reader.onData);
        this._buffer = Buffer.from(leftover);
        socket.on("data", (chunk) => this._onData(chunk));
        socket.once("close", () => this._emitClose(1006));
        socket.once("error", (error) => this._fail(error));
        socket.once("end", () => this._emitClose(1000));
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        if (this._buffer.length) this._parseFrames();
    }
    _onData(chunk) {
        this._buffer = Buffer.concat([this._buffer, chunk]);
        this._parseFrames();
    }
    _parseFrames() {
        for (;;) {
            if (this._buffer.length < 2) return;
            const b0 = this._buffer[0];
            const b1 = this._buffer[1];
            const fin = (b0 & 0x80) !== 0;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let offset = 2;
            if (len === 126) {
                if (this._buffer.length < 4) return;
                len = this._buffer.readUInt16BE(2);
                offset = 4;
            } else if (len === 127) {
                if (this._buffer.length < 10) return;
                const big = this._buffer.readBigUInt64BE(2);
                if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
                    this._fail(Error("ws frame too large"));
                    return;
                }
                len = Number(big);
                offset = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (this._buffer.length < offset + maskLen + len) return;
            let payload = this._buffer.subarray(offset + maskLen, offset + maskLen + len);
            if (masked) {
                const mask = this._buffer.subarray(offset, offset + 4);
                const unmasked = Buffer.alloc(len);
                for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i % 4];
                payload = unmasked;
            } else {
                payload = Buffer.from(payload);
            }
            this._buffer = this._buffer.subarray(offset + maskLen + len);
            if (opcode === 9) {
                this._writeFrame(payload, 10);
                continue;
            }
            if (opcode === 10) continue;
            if (opcode === 8) {
                const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
                this._writeFrame(Buffer.alloc(0), 8);
                this._emitClose(code);
                return;
            }
            if (opcode === 0) {
                this._fragments.push(payload);
                if (fin) {
                    const data = Buffer.concat(this._fragments);
                    const op = this._fragOpcode;
                    this._fragments = [];
                    this._fragOpcode = null;
                    this._dispatchMessage(data, op);
                }
            } else if (opcode === 1 || opcode === 2) {
                if (fin) this._dispatchMessage(payload, opcode);
                else {
                    this._fragments = [payload];
                    this._fragOpcode = opcode;
                }
            }
        }
    }
    _dispatchMessage(data, opcode) {
        const event = new Event("message");
        Object.defineProperty(event, "data", {
            value:
                opcode === 2
                    ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
                    : data.toString("utf8"),
        });
        this.dispatchEvent(event);
    }
    _writeFrame(data, opcode) {
        if (!this._socket || this._socket.destroyed) return;
        this._socket.write(encodeWsFrame(data, opcode));
    }
    send(data) {
        if (this.readyState !== 1) throw Error("WebSocket is not open");
        const isBinary = typeof data !== "string";
        this._writeFrame(data, isBinary ? 2 : 1);
    }
    close(code = 1000) {
        if (this.readyState === 3) return;
        this.readyState = 2;
        try {
            const payload = Buffer.alloc(2);
            payload.writeUInt16BE(code, 0);
            this._writeFrame(payload, 8);
        } catch {}
        try { this._socket?.end(); } catch {}
        try { this._socket?.destroy(); } catch {}
        this._emitClose(code);
    }
    _emitClose(code) {
        if (this._closed) return;
        this._closed = true;
        this.readyState = 3;
        const event = new Event("close");
        Object.defineProperty(event, "code", { value: code });
        this.dispatchEvent(event);
    }
    _fail(error) {
        if (this._closed) return;
        this.readyState = 3;
        this.dispatchEvent(new Event("error"));
        this._emitClose(1006);
    }
}

export async function openOutboundWebSocket(url) {
    const proxy = await ensureProxy();
    if (!proxy) return new WebSocket(url);
    return new ProxiedWebSocket(url);
}

function schemeOf(uri) {
    const idx = String(uri).indexOf(":");
    return idx > 0 ? String(uri).slice(0, idx).toLowerCase() : "";
}

export function validateProxyUri(uri) {
    const value = typeof uri === "string" ? uri.trim() : "";
    if (!value) throw Error("proxy URI is empty");
    if (value.length > 4096) throw Error("proxy URI is too long");
    const scheme = schemeOf(value);
    if (["http", "https", "socks", "socks5", "socks5h"].includes(scheme)) {
        let parsed;
        try {
            parsed = new URL(value);
        } catch {
            throw Error("proxy URI is not a valid URL");
        }
        if (!parsed.hostname) throw Error("proxy URI must include a host");
        const port = Number(parsed.port) || (scheme === "http" ? 80 : 1080);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            throw Error("proxy URI has an invalid port");
        return scheme;
    }
    if (scheme === "vless" || scheme === "vmess") {
        buildXrayConfig(value, 1080);
        return scheme;
    }
    throw Error(
        "Unsupported proxy scheme; use http://, socks5://, vless://, or vmess://",
    );
}

function maskProxyUri(uri) {
    const scheme = schemeOf(uri);
    try {
        if (scheme === "vless") {
            const u = new URL(uri);
            const net = u.searchParams.get("type") || "tcp";
            const security = u.searchParams.get("security") || "none";
            return `vless://***@${u.hostname}:${Number(u.port) || 443} (${net}, ${security})`;
        }
        if (scheme === "http" || scheme === "https" || scheme.startsWith("socks")) {
            const u = new URL(uri);
            return `${scheme}://${u.hostname}:${Number(u.port) || (scheme === "http" ? 8080 : 1080)}`;
        }
        if (scheme === "vmess") {
            const encoded = uri.slice("vmess://".length).split("#")[0].trim();
            const v = JSON.parse(
                Buffer.from(
                    encoded.replace(/-/g, "+").replace(/_/g, "/"),
                    "base64",
                ).toString("utf8"),
            );
            return `vmess://***@${v.add}:${Number(v.port) || 443} (${v.net || "tcp"}, ${v.tls || "none"})`;
        }
    } catch {}
    return scheme ? `${scheme}://...` : "configured";
}

export async function proxyStatus() {
    const uri = await activeUri();
    const scheme = schemeOf(uri);
    const proxies = savedConfig.proxies.map(({ id, uri, last_test }) => ({
        id,
        type: schemeOf(uri),
        preview: maskProxyUri(uri),
        removable: true,
        last_test: last_test ?? null,
    }));
    const env = envUri();
    if (env) proxies.unshift({
        id: "env",
        type: schemeOf(env),
        preview: maskProxyUri(env),
        removable: false,
        last_test: savedConfig.env_test?.fingerprint === proxyFingerprint(env)
            ? savedConfig.env_test.result : null,
    });
    const result = {
        configured: Boolean(uri),
        type: scheme || null,
        source: uri ? (savedConfig.active_id === "env" ? "env" : "dashboard") : null,
        running: Boolean(proxyState),
        preview: uri ? maskProxyUri(uri) : null,
        active_id: savedConfig.active_id,
        direct_test: savedConfig.direct_test ?? null,
        proxies,
    };
    if (scheme === "vless" || scheme === "vmess")
        result.xray = await managedXrayInfo();
    return result;
}

function proxyError(status, message) {
    return Object.assign(Error(message), { status });
}

function updateConfig(update) {
    const change = pendingChange.then(async () => {
        await loadSavedProxy();
        const next = update(savedConfig);
        if (next === savedConfig) return { ...await proxyStatus(), changed: false };
        const routeChanged = uriFor(next) !== uriFor(savedConfig);
        const candidate = routeChanged ? await createProxy(uriFor(next)) : undefined;
        const tmp = PROXY_FILE + "." + randomBytes(8).toString("hex") + ".tmp";
        try {
            await mkdir(dirname(PROXY_FILE), { recursive: true });
            await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600, flag: "wx" });
            await rename(tmp, PROXY_FILE);
        } catch (error) {
            await candidate?.cleanup?.().catch(() => {});
            await rm(tmp, { force: true }).catch(() => {});
            throw error;
        }
        if (routeChanged) {
            await proxyInit?.catch(() => {});
            const previous = proxyState;
            savedConfig = next;
            proxyState = candidate;
            proxyInit = null;
            await previous?.cleanup?.().catch(() => {});
        } else {
            savedConfig = next;
        }
        return { ...await proxyStatus(), changed: routeChanged };
    });
    pendingChange = change.catch(() => {});
    return change;
}

export function setProxyConfig(uri, { activate = true } = {}) {
    const value = typeof uri === "string" ? uri.trim() : "";
    validateProxyUri(value);
    return updateConfig(config => {
        const existing = config.proxies.find(entry => entry.uri === value);
        if (!existing && config.proxies.length >= 100)
            throw proxyError(409, "Remove a saved proxy before adding another");
        const proxy = existing ?? { id: randomBytes(16).toString("hex"), uri: value };
        return {
            ...config,
            active_id: activate ? proxy.id : config.active_id,
            proxies: existing ? config.proxies : [...config.proxies, proxy],
        };
    });
}

export function selectProxyConfig(id) {
    return updateConfig(config => {
        if (id !== null && !(id === "env" ? envUri() : config.proxies.some(proxy => proxy.id === id)))
            throw proxyError(404, "Proxy not found");
        return id === config.active_id ? config : { ...config, active_id: id };
    });
}

export function clearProxyConfig() {
    return selectProxyConfig(null);
}

export function deleteProxyConfig(id) {
    return updateConfig(config => {
        if (!config.proxies.some(proxy => proxy.id === id))
            throw proxyError(404, "Saved proxy not found");
        if (id === config.active_id)
            throw proxyError(409, "Select another proxy or Direct before removing the active proxy");
        return { ...config, proxies: config.proxies.filter(proxy => proxy.id !== id) };
    });
}

function proxyFingerprint(uri) {
    return createHash("sha256").update(uri).digest("hex");
}

export async function testProxyConnection() {
    await loadSavedProxy();
    const id = savedConfig.active_id;
    const uri = uriFor(savedConfig);
    const proxy = await ensureProxy();
    if (id !== savedConfig.active_id || uri !== uriFor(savedConfig))
        throw proxyError(409, "The outbound route changed. Test it again.");
    const attempts = [
        {
            url: "https://ipwho.is/",
            parse: (j) => ({
                ip: j.ip,
                country: j.country,
                country_code: j.country_code,
                region: j.region,
                city: j.city,
                isp: j.connection?.isp ?? j.connection?.org ?? null,
            }),
        },
        {
            url: "https://ipinfo.io/json",
            parse: (j) => ({
                ip: j.ip,
                country: j.country,
                country_code: j.country,
                region: j.region,
                city: j.city,
                isp: j.org ?? null,
            }),
        },
    ];
    let lastError = null;
    let result;
    for (const attempt of attempts) {
        try {
            const res = await fetchUsingProxy(attempt.url, {
                headers: { Accept: "application/json" },
                signal: AbortSignal.timeout(15000),
            }, proxy);
            if (!res.ok) throw Error(`HTTP ${res.status}`);
            const body = await res.json();
            if (body?.success === false) throw Error(body.message || "lookup failed");
            const parsed = attempt.parse(body);
            if (!net.isIP(parsed.ip)) throw Error("response did not include a valid IP");
            result = {
                tested_at_ms: Date.now(),
                tested_via: attempt.url,
                ...Object.fromEntries(Object.entries(parsed).map(([key, value]) => [
                    key, typeof value === "string" ? value.slice(0, 200) : null,
                ])),
            };
            break;
        } catch (error) {
            lastError = error;
        }
    }
    if (!result) throw Error(`proxy IP test failed: ${lastError?.message ?? "unknown error"}`);
    const status = await updateConfig(config => {
        if (id === null) return { ...config, direct_test: result };
        if (id === "env") {
            if (envUri() !== uri) return config;
            return { ...config, env_test: { fingerprint: proxyFingerprint(uri), result } };
        }
        const entry = config.proxies.find(proxy => proxy.id === id && proxy.uri === uri);
        if (!entry) return config;
        return {
            ...config,
            proxies: config.proxies.map(proxy => proxy === entry ? { ...proxy, last_test: result } : proxy),
        };
    });
    const { changed, ...view } = status;
    return { object: "outbound_proxy.test", direct: !proxy, proxy: view, ...result };
}
