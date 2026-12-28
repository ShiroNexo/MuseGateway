import { randomUUID, getRandomValues } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { openOutboundWebSocket, proxyFetch } from "../net/proxy.mjs";

const ORIGIN = process.env.MUSE_ORIGIN ?? "https://muse.ai";
// muse.ai's pairing route only accepts cookie-bearing requests whose Origin is the extension.
const PAIR_ORIGIN =
    process.env.MUSE_PAIRING_ORIGIN ??
    "chrome-extension://peepoimgofiaeppbeoipiemipdgfofhf";
const WS_BASE = "wss://hatch.metaaivm.com/v1/noise";
const APP_ID = "muse-chrome-extension";
const GATES = [
    "muse-extension-web-push-wake",
    "muse-extension-block-local-addresses",
];
const JSON_HEADERS = { "Content-Type": "application/json" };
const te = new TextEncoder();
const td = new TextDecoder();
const b0 = new Uint8Array();
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- helpers ----------
function concat(...parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) (out.set(p, o), (o += p.length));
    return out;
}
async function hmac(key, data) {
    const k = await crypto.subtle.importKey(
        "raw",
        key,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
async function hkdf(ck, ikm, n) {
    const r = await hmac(ck, ikm);
    const i = await hmac(r, Uint8Array.of(1));
    const a = await hmac(r, concat(i, Uint8Array.of(2)));
    if (n === 2) return [i, a];
    return [i, a, await hmac(r, concat(a, Uint8Array.of(3)))];
}

// ---------- protobuf (minimal) ----------
function vint(n) {
    let v = BigInt.asUintN(64, BigInt(n));
    const out = [];
    while (v > 127n) (out.push(Number(v & 127n) | 128), (v >>= 7n));
    out.push(Number(v));
    return Uint8Array.from(out);
}
const tag = (num, wire) => vint((num << 3) | wire);
const fVarint = (num, v) => concat(tag(num, 0), vint(v));
const fBytes = (num, b) =>
    b && b.length ? concat(tag(num, 2), vint(b.length), b) : null;
const fStr = (num, s) => (s ? fBytes(num, te.encode(s)) : null);
function pack(parts) {
    const use = parts.filter(Boolean);
    const out = new Uint8Array(use.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of use) (out.set(p, o), (o += p.length));
    return out;
}
class Reader {
    constructor(buf) {
        this.b = buf;
        this.i = 0;
    }
    varint() {
        let r = 0n,
            s = 0n;
        for (;;) {
            const x = this.b[this.i++];
            r |= BigInt(x & 127) << s;
            if (!(x & 128)) return r;
            s += 7n;
        }
    }
    skip(w) {
        if (w === 0) return void this.varint();
        if (w === 1) return void (this.i += 8);
        if (w === 5) return void (this.i += 4);
        if (w === 2) return void (this.i += Number(this.varint()));
        throw Error(`bad wire type ${w}`);
    }
    fields() {
        const out = [];
        while (this.i < this.b.length) {
            const t = Number(this.varint()),
                num = t >> 3,
                w = t & 7;
            if (w === 0) out.push([num, w, Number(this.varint())]);
            else if (w === 2) {
                const n = Number(this.varint());
                out.push([num, w, this.b.subarray(this.i, this.i + n)]);
                this.i += n;
            } else (out.push([num, w, null]), this.skip(w));
        }
        return out;
    }
}
const find = (fs, num) => fs.find((f) => f[0] === num)?.[2];

// NoiseTransportFrame {1 chunk_id int64, 2 chunk_index uint32, 3 total_chunks uint32, 4 payload bytes}
const CHUNK = 65489;
function transportFrames(envelope) {
    const total = Math.max(1, Math.ceil(envelope.length / CHUNK));
    if (total > 256)
        throw Error(`payload too large (${envelope.length} bytes)`);
    const id = BigInt.asIntN(
        64,
        BigInt(
            `0x${Buffer.from(getRandomValues(new Uint8Array(8))).toString("hex")}`,
        ),
    );
    const frames = [];
    for (let i = 0; i < total; i++) {
        const part = envelope.subarray(
            i * CHUNK,
            Math.min((i + 1) * CHUNK, envelope.length),
        );
        frames.push(
            pack([
                fVarint(1, id),
                fVarint(2, i),
                fVarint(3, total),
                fBytes(4, part),
            ]),
        );
    }
    return frames;
}
class FrameAssembler {
    constructor() {
        this.pending = new Map();
    }
    push(buf) {
        const fs = new Reader(buf).fields();
        const id = String(find(fs, 1) ?? 0),
            idx = find(fs, 2),
            total = find(fs, 3),
            part = find(fs, 4) ?? b0;
        if (!(total >= 1 && total <= 256)) throw Error("bad chunk count");
        let e = this.pending.get(id);
        if (!e) ((e = { total, parts: new Map() }), this.pending.set(id, e));
        e.parts.set(idx, part);
        if (e.parts.size < e.total) return null;
        this.pending.delete(id);
        const list = [];
        for (let i = 0; i < e.total; i++) list.push(e.parts.get(i) ?? b0);
        return concat(...list);
    }
}

// hatch.noise.ServiceFrame
const header = (k, v) => pack([fStr(1, k), fStr(2, v)]);
const sfRequest = (streamId, { verb, path, headers, body }) =>
    pack([
        fVarint(1, streamId),
        fBytes(
            2,
            pack([
                fStr(1, verb),
                fStr(2, path),
                ...headers.map(([k, v]) => fBytes(3, header(k, v))),
                fBytes(4, body),
                fVarint(5, 1), // end_body
            ]),
        ),
    ]);
const sfReset = (streamId, reason) =>
    pack([
        fVarint(1, streamId),
        fBytes(5, pack([fVarint(1, 1), fStr(2, reason)])),
    ]); // Reset.CANCELLED = 1
function decodeServiceFrame(buf) {
    const fs = new Reader(buf).fields();
    const streamId = Number(find(fs, 1) ?? 0);
    for (const [num, , val] of fs) {
        if (num === 3) {
            const r = new Reader(val).fields();
            return {
                streamId,
                kind: "response",
                status: Number(find(r, 1) ?? 0),
                headers: r
                    .filter((x) => x[0] === 2)
                    .map((x) => {
                        const h = new Reader(x[2]).fields();
                        return {
                            key: td.decode(find(h, 1) ?? b0),
                            value: td.decode(find(h, 2) ?? b0),
                        };
                    }),
                body: find(r, 3) ?? b0,
                endBody: (find(r, 4) ?? 0) === 1,
            };
        }
        if (num === 4) {
            const c = new Reader(val).fields();
            return {
                streamId,
                kind: "chunk",
                data: find(c, 1) ?? b0,
                endBody: (find(c, 2) ?? 0) === 1,
            };
        }
        if (num === 5) {
            const r = new Reader(val).fields();
            return {
                streamId,
                kind: "reset",
                code: Number(find(r, 1) ?? 0),
                reason: td.decode(find(r, 2) ?? b0),
            };
        }
    }
    return null;
}

// ---------- Noise XX (Noise_XX_25519_AESGCM_SHA256) ----------
const LOW_ORDER = [
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83eb74fb7b2a9ba4957cfb7bb5ab9b84af8c02",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
].map((h) => Uint8Array.from(Buffer.from(h, "hex")));
function eq(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}
async function genKey() {
    const k = await crypto.subtle.generateKey({ name: "X25519" }, false, [
        "deriveBits",
    ]);
    return {
        priv: k.privateKey,
        pub: new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey)),
    };
}
async function dh(priv, pubBytes) {
    if (pubBytes.length !== 32)
        throw Error("x25519: invalid public key length");
    for (const bad of LOW_ORDER)
        if (eq(pubBytes, bad))
            throw Error("x25519: rejected low-order public key");
    const pub = await crypto.subtle.importKey(
        "raw",
        pubBytes,
        { name: "X25519" },
        false,
        [],
    );
    const bits = new Uint8Array(
        await crypto.subtle.deriveBits(
            { name: "X25519", public: pub },
            priv,
            256,
        ),
    );
    if (bits.every((x) => x === 0)) throw Error("x25519: all-zero output");
    return bits;
}
function nonceFor(n) {
    const out = new Uint8Array(12),
        dv = new DataView(out.buffer);
    dv.setUint32(4, Math.floor(n / 2 ** 32), false);
    dv.setUint32(8, n >>> 0, false);
    return out;
}
class Cipher {
    constructor() {
        this.key = null;
        this.n = 0;
        this.chain = Promise.resolve();
    }
    async init(key) {
        this.key = key;
        this.enc = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [
            "encrypt",
        ]);
        this.dec = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [
            "decrypt",
        ]);
        this.n = 0;
    }
    async encrypt(ad, data) {
        if (!this.key) return data;
        if (this.n >= Number.MAX_SAFE_INTEGER) throw Error("nonce exhausted");
        return new Uint8Array(
            await crypto.subtle.encrypt(
                {
                    name: "AES-GCM",
                    iv: nonceFor(this.n++),
                    additionalData: ad,
                    tagLength: 128,
                },
                this.enc,
                data,
            ),
        );
    }
    async decrypt(ad, data) {
        if (!this.key) return data;
        if (this.n >= Number.MAX_SAFE_INTEGER) throw Error("nonce exhausted");
        return new Uint8Array(
            await crypto.subtle.decrypt(
                {
                    name: "AES-GCM",
                    iv: nonceFor(this.n++),
                    additionalData: ad,
                    tagLength: 128,
                },
                this.dec,
                data,
            ),
        );
    }
    run(fn) {
        const t = this.chain;
        let done;
        this.chain = new Promise((r) => (done = r));
        return t.then(fn).finally(done);
    }
}
class Symmetric {
    constructor() {
        this.ck = new Uint8Array(32);
        this.h = new Uint8Array(32);
        this.c = new Cipher();
    }
    async initialize() {
        const name = te.encode("Noise_XX_25519_AESGCM_SHA256");
        const h = new Uint8Array(32);
        h.set(name);
        this.h = h;
        this.ck = new Uint8Array(h);
        await this.mixHash(b0);
    }
    async mixHash(d) {
        this.h = new Uint8Array(
            await crypto.subtle.digest("SHA-256", concat(this.h, d)),
        );
    }
    async mixKey(ikm) {
        const [ck, k] = await hkdf(this.ck, ikm, 2);
        this.ck = ck;
        this.c = new Cipher();
        await this.c.init(k);
    }
    async encryptAndHash(d) {
        const out = await this.c.encrypt(this.h, d);
        await this.mixHash(out);
        return out;
    }
    async decryptAndHash(d) {
        const out = await this.c.decrypt(this.h, d);
        await this.mixHash(d);
        return out;
    }
    async split() {
        const [k1, k2] = await hkdf(this.ck, b0, 2);
        const a = new Cipher(),
            b = new Cipher();
        await a.init(k1);
        await b.init(k2);
        return [a, b];
    }
}
class Handshake {
    constructor() {
        this.s = new Symmetric();
    }
    async initialize() {
        await this.s.initialize();
    }
    async writeMessage1(payload) {
        this.e = await genKey();
        await this.s.mixHash(this.e.pub);
        return concat(this.e.pub, await this.s.encryptAndHash(payload));
    }
    async readMessage2(msg) {
        if (msg.length < 96)
            throw Error(`noise: message2 too short (${msg.length})`);
        let o = 0;
        this.re = msg.subarray(o, o + 32);
        o += 32;
        await this.s.mixHash(this.re);
        await this.s.mixKey(await dh(this.e.priv, this.re));
        this.rs = await this.s.decryptAndHash(msg.subarray(o, o + 48));
        o += 48;
        await this.s.mixKey(await dh(this.e.priv, this.rs));
        return this.s.decryptAndHash(msg.subarray(o));
    }
    async writeMessage3(payload) {
        const e2 = await genKey();
        const c = await this.s.encryptAndHash(e2.pub);
        await this.s.mixKey(await dh(e2.priv, this.re)); // "se": client static x responder ephemeral
        return concat(c, await this.s.encryptAndHash(payload));
    }
    split() {
        return this.s.split();
    }
}

// ---------- remote-verification (RV) attestation ----------
// Message2 payload: {1 attestation bytes, 2 state enum (1=unprovisioned, 2=provisioned), 3 vm_nonce bytes(32), 4 vm_proof bytes(32)}
export function parseRv(buf) {
    if (buf.length > 65535) return null;
    try {
        let state, att, nonce, proof;
        for (const [num, w, v] of new Reader(buf).fields()) {
            if (num === 1 && w === 2 && att === undefined) att = v;
            else if (num === 2 && w === 0 && state === undefined) state = v;
            else if (num === 3 && w === 2 && nonce === undefined) nonce = v;
            else if (num === 4 && w === 2 && proof === undefined) proof = v;
            else return null;
        }
        if (att === undefined || nonce?.length !== 32) return null;
        if (state === 1)
            return proof === undefined
                ? { state: "unprovisioned", attestation: att, vmNonce: nonce }
                : null;
        if (state === 2 && proof?.length === 32)
            return {
                state: "provisioned",
                attestation: att,
                vmNonce: nonce,
                vmProof: proof,
            };
        return null;
    } catch {
        return null;
    }
}
async function rvProof(
    rv,
    { notaryToken, rvKey },
    message1Hash,
    handshakeHash,
    clientNonce,
) {
    const k = new Uint8Array(rvKey);
    if (k.length !== 32) throw Error("rv_key_invalid");
    if (typeof notaryToken !== "string" || !notaryToken.trim())
        throw Error("notary_token_missing");
    const f1 = fStr(1, notaryToken.trim());
    if (rv.state === "unprovisioned") return pack([f1, fBytes(2, k)]);
    const proofKey = await hmac(
        k,
        te.encode("hatch.noise-auth.key.v1vm-proof-key"),
    );
    const expected = await hmac(
        proofKey,
        concat(
            te.encode("hatch.noise-auth.vm-proof.v1"),
            message1Hash,
            clientNonce,
            rv.vmNonce,
        ),
    );
    if (!eq(expected, rv.vmProof)) throw Error("rv_key_rejected");
    const clientKey = await hmac(
        k,
        te.encode("hatch.noise-auth.key.v1client-proof-key"),
    );
    const proof = await hmac(
        clientKey,
        concat(
            te.encode("hatch.noise-auth.client-proof.v1"),
            handshakeHash,
            rv.vmNonce,
            clientNonce,
        ),
    );
    return pack([f1, fBytes(3, proof)]);
}

export { Handshake as NoiseHandshake };

// ---------- onboarding / pairing (HTTPS, cookie) ----------

async function pairRequest(cookie, payload) {
    return proxyFetch(`${ORIGIN}/api/hatch/extension-pairing`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Cookie: cookie,
            Origin: PAIR_ORIGIN,
        },
        redirect: "error",
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
    }).catch((e) => {
        throw Error(`pairing transport error: ${e.cause?.code ?? e.message}`);
    });
}

export async function pair({ cookie, vmId, gatewayUrl, vmName } = {}) {
    if (!cookie) throw Error("cookie required (Cookie header for muse.ai)");
    const sel = gatewayUrl
        ? { gatewayUrl, ...(vmName ? { vmName } : {}) }
        : vmId
          ? { vmId }
          : {};
    const payload = {
        version: 2,
        ...sel,
        extensionConfig: { gates: GATES },
    };
    const res = await pairRequest(cookie, payload);
    const body = await res.json().catch(() => null);
    if (res.status === 401 && !body?.code) throw Error("signed out (401)");
    if (!res.ok || !body)
        throw Error(
            `pairing failed: HTTP ${res.status} ${body?.code ?? ""}`.trim(),
        );
    if (
        body.version !== 2 ||
        !body.vmId ||
        !body.token ||
        !body.gatewayIdentity
    )
        throw Error("pairing invalid response");
    return {
        vmId: body.vmId,
        token: body.token,
        notaryToken: body.noiseNotaryToken ?? null,
        gatewayIdentity: body.gatewayIdentity,
        vmState: body.vmState ?? null,
        configScope: body.configScope ?? null,
        gateValues: body.gateValues ?? null,
        fetchedAt: Date.now(),
    };
}

export async function wakeVm({
    cookie,
    vmId,
    trigger = "mount",
    retryCount = 0,
    attemptId,
    openId,
    awayMs = 0,
    timeoutMs = 10000,
} = {}) {
    if (!cookie) throw Error("cookie required (Cookie header for muse.ai)");
    if (!vmId) throw Error("vmId required");
    const payload = {
        vm_id: vmId,
        retry_count: Math.max(0, Number(retryCount) || 0),
        connect_attempt_id: attemptId ?? randomUUID(),
        wake_trigger: trigger,
        open_id: openId ?? randomUUID(),
        away_ms: Math.max(0, Number(awayMs) || 0),
    };
    const res = await proxyFetch(`${ORIGIN}/api/hatch/vm/wake`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "*/*",
            "Accept-Language": "en-US,en;q=0.9",
            "Cache-Control": "no-cache",
            Cookie: cookie,
            Origin: ORIGIN,
            Referer: `${ORIGIN}/`,
            "Sec-Fetch-Dest": "empty",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Site": "same-origin",
            "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
            "sec-ch-prefers-color-scheme": "dark",
            "sec-ch-ua":
                '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": '"Windows"',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
    }).catch((e) => {
        throw Error(`wake transport error: ${e.cause?.code ?? e.message}`);
    });
    const body = await res.json().catch(() => null);
    if (!res.ok)
        throw Error(
            `wake failed: HTTP ${res.status} ${body?.error ?? body?.status ?? ""}`.trim(),
        );
    return { status: body?.status ?? "unknown", statusCode: res.status };
}

// ---------- Noise channel ----------
export class MuseClient {
    constructor(creds) {
        this.creds = creds;
        this.streamId = 1;
        this.pending = new Map();
        this.buf = [];
        this.waiter = null;
        this.handshakeState = null;
    }
    // opts: { cookie?, vmType?="standard"|"confidential", rv?={notaryToken, rvKey}, allowUnprovisioned?, verifyPeer?, forceRefresh? }
    async connect(opts = {}) {
        const c = this.creds;
        const age = Date.now() - (c.fetchedAt ?? 0);
        if (opts.cookie && (opts.forceRefresh || age >= 25 * 60_000)) {
            Object.assign(
                this.creds,
                await pair({ cookie: opts.cookie, vmId: c.vmId }),
            );
        }
        const url = `${WS_BASE}?${new URLSearchParams({
            vm_id: c.vmId,
            auth_token: c.token,
            app_id: APP_ID,
            request_id: randomUUID(),
            ...(c.notaryToken ? { notary_token: c.notaryToken } : {}),
        })}`;
        const attempts = Math.max(1, Number(opts.attempts) || 4);
        const retryBaseMs = Math.max(0, Number(opts.retryBaseMs) || 400);
        const retryMaxMs = Math.max(0, Number(opts.retryMaxMs) || 0);
        const connectTimeoutMs = Math.max(
            1000,
            Number(opts.connectTimeoutMs) || 15000,
        );
        for (let attempt = 0; ; attempt++) {
            let ws;
            let timer = null;
            let abandoned = false;
            try {
                const wsPromise = openOutboundWebSocket(url);
                const once = async () => {
                    ws = await wsPromise;
                    if (abandoned) {
                        try { ws.close(); } catch {}
                        throw Error("ws connect timeout");
                    }
                    ws.binaryType = "arraybuffer";
                    await new Promise((res, rej) => {
                        ws.addEventListener("open", res, { once: true });
                        ws.addEventListener(
                            "error",
                            () => rej(Error("ws error")),
                            { once: true },
                        );
                        ws.addEventListener(
                            "close",
                            (e) => rej(Error(`ws closed ${e.code}`)),
                            { once: true },
                        );
                    });
                    this.buf = [];
                    this.err = null;
                    this.waiter = null;
                    this.ws = ws;
                    ws.addEventListener("message", (e) => {
                        if (this.ws !== ws) return;
                        if (e.data instanceof ArrayBuffer)
                            this._raw(new Uint8Array(e.data));
                        else this._fail(Error("non-binary ws frame"));
                    });
                    ws.addEventListener("close", () => {
                        if (this.ws !== ws) return;
                        this.ws = null;
                        this._fail(Error("ws closed"));
                    });
                    await this._handshake(opts);
                    return this;
                };
                const timeout = new Promise((_, reject) => {
                    timer = setTimeout(
                        () =>
                            reject(
                                Object.assign(Error("ws connect timeout"), {
                                    code: "connect_timeout",
                                }),
                            ),
                        connectTimeoutMs,
                    );
                    timer.unref?.();
                });
                const result = await Promise.race([once(), timeout]);
                clearTimeout(timer);
                return result;
            } catch (e) {
                clearTimeout(timer);
                abandoned = true;
                try {
                    ws?.close();
                } catch {}
                if (attempt >= attempts - 1) throw e;
                console.error(
                    `[connect] attempt ${attempt + 1} failed: ${e.message}, retrying`,
                );
                if (opts.onRetry) {
                    try {
                        await opts.onRetry(attempt + 1, e);
                    } catch {}
                }
                const wait = retryBaseMs * 2 ** attempt;
                await delay(retryMaxMs ? Math.min(retryMaxMs, wait) : wait);
            }
        }
    }
    _raw(bytes) {
        if (this.waiter) (this.waiter.resolve(bytes), (this.waiter = null));
        else this.buf.push(bytes);
    }
    _fail(err) {
        if (this.waiter) (this.waiter.reject(err), (this.waiter = null));
        this.err ??= err;
        for (const p of [...this.pending.values()])
            p({ kind: "error", error: this.err });
        this.pending.clear();
    }
    _next() {
        if (this.buf.length) return Promise.resolve(this.buf.shift());
        if (this.err) return Promise.reject(this.err);
        return new Promise(
            (resolve, reject) => (this.waiter = { resolve, reject }),
        );
    }
    async _handshake(opts = {}) {
        const hs = new Handshake();
        await hs.initialize();
        const clientNonce = getRandomValues(new Uint8Array(32));
        const payload1 = pack([fBytes(1, clientNonce)]);
        this.ws.send(await hs.writeMessage1(payload1));
        const message1Hash = hs.s.h.slice();
        const msg2 = await this._next();
        const payload2 = await hs.readMessage2(msg2);
        const handshakeHash = hs.s.h.slice();
        const serverStaticPublicKey = hs.rs.slice();
        const rv = parseRv(payload2);
        const vmType = rv ? "confidential" : "standard";
        const want = opts.vmType ?? "standard";
        if (vmType !== want) throw Error("vm_type_mismatch");
        await opts.verifyPeer?.({
            target: { vmId: this.creds.vmId },
            vmType,
            rvState: rv?.state ?? null,
            attestation: rv?.attestation ?? payload2,
            serverStaticPublicKey,
            handshakeHash,
            clientNonce,
        });
        let m3 = b0;
        if (rv) {
            if (rv.state === "unprovisioned" && !opts.allowUnprovisioned)
                throw Error("rv_key_provisioning_required");
            if (!opts.rv) throw Error("rv_credentials_unavailable");
            m3 = await rvProof(
                rv,
                opts.rv,
                message1Hash,
                handshakeHash,
                clientNonce,
            );
        }
        this.handshakeState = {
            vmType,
            rvState: rv?.state ?? null,
            handshakeHash: Buffer.from(handshakeHash).toString("hex"),
            payload2Length: payload2.length,
        };
        this.ws.send(await hs.writeMessage3(m3));
        [this.send, this.recv] = await hs.split();
        this.asm = new FrameAssembler();
        this._pump();
    }
    _pump() {
        (async () => {
            for (;;) {
                const raw = await this._next();
                const pt = await this.recv.run(() =>
                    this.recv.decrypt(b0, raw),
                );
                const env = this.asm.push(pt);
                if (!env) continue;
                const payload = find(new Reader(env).fields(), 1) ?? b0; // ServiceResponse {1 payload}
                const frame = decodeServiceFrame(payload);
                if (frame) this.pending.get(frame.streamId)?.(frame);
            }
        })().catch((e) => this._fail(e));
    }
    _sendSF(sf) {
        const env = pack([fBytes(2, sf)]); // ServiceRequest {1 service=daemon(0), 2 payload}
        const frames = transportFrames(env);
        return this.send.run(async () => {
            for (const f of frames)
                this.ws.send(await this.send.encrypt(b0, f));
        });
    }

    request({
        method = "GET",
        path,
        headers = {},
        body,
        timeoutMs = 30000,
        maxBytes = Infinity,
        signal,
    } = {}) {
        if (signal?.aborted) return Promise.reject(signal.reason);
        if (!this.send) return Promise.reject(Error("not connected"));
        const streamId = this.streamId++;
        const bodyBytes =
            typeof body === "string"
                ? te.encode(body)
                : body
                  ? new Uint8Array(body)
                  : b0;
        const hs = [
            ["x-app-id", APP_ID],
            ["x-request-id", randomUUID()],
            ["Accept-Language", "en-US"],
            ...Object.entries(headers),
        ];
        return new Promise((resolve, reject) => {
            let status = 0,
                respHeaders = [],
                headDone = false;
            const parts = [];
            let bodySize = 0;
            const cancel = (err) => {
                if (!this.pending.has(streamId)) return;
                done(err);
                this._sendSF(sfReset(streamId, "cancel")).catch(() => {});
            };
            const onAbort = () => cancel(signal.reason);
            const timer =
                timeoutMs > 0
                    ? setTimeout(
                          () => cancel(Object.assign(Error("request timeout"), { code: "request_timeout" })),
                          timeoutMs,
                      )
                    : null;
            const done = (err) => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                this.pending.delete(streamId);
                err
                    ? reject(err)
                    : resolve({
                          status,
                          headers: respHeaders,
                          body: concat(...parts),
                      });
            };
            const append = (bytes) => {
                if (bytes.length === 0) return true;
                bodySize += bytes.length;
                if (bodySize > maxBytes) {
                    cancel(Object.assign(Error("Response exceeded the byte limit"), {
                        code: "response_too_large",
                    }));
                    return false;
                }
                parts.push(bytes);
                return true;
            };
            this.pending.set(streamId, (f) => {
                if (f.kind === "error") return done(f.error);
                if (f.kind === "reset")
                    return done(Error(`stream reset (${f.code}): ${f.reason}`));
                if (f.kind === "response" && !headDone) {
                    headDone = true;
                    status = f.status;
                    respHeaders = f.headers;
                    if (!append(f.body)) return;
                    if (f.endBody) done();
                    return;
                }
                if (f.kind === "chunk") {
                    if (!append(f.data)) return;
                    if (f.endBody) done();
                }
            });
            signal?.addEventListener("abort", onAbort, { once: true });
            this._sendSF(
                sfRequest(streamId, {
                    verb: method,
                    path,
                    headers: hs,
                    body: bodyBytes,
                }),
            ).catch(done);
        });
    }

    // Long-lived HTTP-over-Noise with NDJSON lines. Returns {head, first, done, abort}.
    stream(
        {
            method = "POST",
            path,
            headers = JSON_HEADERS,
            body,
            timeoutMs = 0,
        } = {},
        { onRecord } = {},
    ) {
        if (!this.send) throw Error("not connected");
        const streamId = this.streamId++;
        const bodyBytes =
            typeof body === "string"
                ? te.encode(body)
                : body
                  ? new Uint8Array(body)
                  : b0;
        const hs = [
            ["x-app-id", APP_ID],
            ["x-request-id", randomUUID()],
            ["Accept-Language", "en-US"],
            ...Object.entries(headers),
        ];
        const dec = new TextDecoder();
        let buf = "",
            chain = Promise.resolve(),
            aborted = false,
            headDone = false,
            gotFirst = false;
        let resolveHead,
            rejectHead,
            resolveFirst,
            resolveDone,
            rejectDone,
            timer = null;
        const head = new Promise(
            (res, rej) => ((resolveHead = res), (rejectHead = rej)),
        );
        const first = new Promise((res) => (resolveFirst = res));
        const done = new Promise(
            (res, rej) => ((resolveDone = res), (rejectDone = rej)),
        );
        done.catch(() => {});
        head.catch(() => {});
        const fail = (err) => {
            if (aborted) return;
            aborted = true;
            clearTimeout(timer);
            this.pending.delete(streamId);
            if (!headDone) rejectHead(err);
            if (!gotFirst) resolveFirst(null);
            rejectDone(err);
        };
        const lines = (text) => {
            buf += text;
            for (let i; (i = buf.indexOf("\n")) >= 0; ) {
                const line = buf.slice(0, i).trim();
                buf = buf.slice(i + 1);
                if (!line || aborted) continue;
                let rec;
                try {
                    rec = JSON.parse(line);
                } catch {
                    rec = { raw: line };
                }
                if (!gotFirst) ((gotFirst = true), resolveFirst(rec));
                chain = chain.then(() => onRecord?.(rec)).catch(fail);
            }
        };
        const finish = () => {
            if (aborted) return;
            if (!headDone) return fail(Error("stream ended before response headers"));
            lines(dec.decode() + "\n");
            chain.then(() => {
                if (aborted) return;
                aborted = true;
                clearTimeout(timer);
                this.pending.delete(streamId);
                if (!gotFirst) resolveFirst(null);
                resolveDone();
            });
        };
        this.pending.set(streamId, (f) => {
            if (f.kind === "error") return fail(f.error);
            if (f.kind === "reset")
                return fail(Error(`stream reset (${f.code}): ${f.reason}`));
            if (f.kind === "response" && !headDone) {
                headDone = true;
                resolveHead({ status: f.status, headers: f.headers });
                if (f.body.length) lines(dec.decode(f.body, { stream: true }));
                if (f.endBody) finish();
                return;
            }
            if (f.kind === "chunk") {
                if (f.data.length) lines(dec.decode(f.data, { stream: true }));
                if (f.endBody) finish();
            }
        });
        if (timeoutMs > 0)
            timer = setTimeout(() => {
                fail(Error("stream timeout"));
                this._sendSF(sfReset(streamId, "cancel")).catch(() => {});
            }, timeoutMs);
        this._sendSF(
            sfRequest(streamId, {
                verb: method,
                path,
                headers: hs,
                body: bodyBytes,
            }),
        ).catch(fail);
        return {
            head,
            first,
            done,
            abort: () => {
                if (aborted) return;
                aborted = true;
                clearTimeout(timer);
                this.pending.delete(streamId);
                this._sendSF(sfReset(streamId, "cancel")).catch(() => {});
                if (!headDone) rejectHead(Object.assign(Error("aborted"), { code: "aborted" }));
                if (!gotFirst) resolveFirst(null);
                resolveDone();
            },
        };
    }

    // ---------- REST-like helpers (all paths the extension uses) ----------
    async call(method, path, body, { timeoutMs, signal, maxBytes } = {}) {
        const isJson = body !== undefined;
        const res = await this.request({
            method,
            path,
            headers: isJson ? JSON_HEADERS : {},
            body: isJson
                ? typeof body === "string"
                    ? body
                    : JSON.stringify(body)
                : undefined,
            timeoutMs,
            signal,
            maxBytes,
        });
        const text = td.decode(res.body);
        let data = text;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {}
        if (res.status < 200 || res.status >= 300) {
            const e = Error(
                `HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`,
            );
            e.status = res.status;
            e.body = data;
            throw e;
        }
        if (data && typeof data === "object" && !Array.isArray(data)) {
            if (data.ok === false && data.error) {
                const e = Error(data.error.message ?? `route error: ${path}`);
                e.code = data.error.code;
                e.body = data;
                throw e;
            }
            if (data.ok === true && Object.hasOwn(data, "result"))
                return data.result;
        }
        return data;
    }
    identity() {
        return this.call("GET", "/identity");
    }
    ping(body = { presence: "active" }) {
        return this.call("POST", "/api/ping", body);
    }
    runtimeState(body = { app_visibility: "foreground" }) {
        return this.call("POST", "/api/client/runtime-state", body);
    }
    wakeKey() {
        return this.call("GET", "/api/client/browser-wake-key");
    }
    version() {
        return this.call("GET", "/version");
    }
    sessions() {
        return this.call("GET", "/api/session/list");
    }
    session(id, options) {
        return this.call("GET", `/api/session/list/${encodeURIComponent(id)}`, undefined, options);
    }
    history(query = {}, options) {
        return this.call("GET", `/chat/history${qs(query)}`, undefined, options);
    }
    historyWindow(query = {}) {
        return this.call("GET", `/chat/history-window${qs(query)}`);
    }
    cancel({ session_id, message_id } = {}) {
        return this.call("POST", "/chat/cancel", {
            ...(session_id ? { session_id } : {}),
            message_id,
        });
    }
    fsStat(body) {
        return this.call("POST", "/fs/stat", body);
    }
    fsList(path) {
        return this.call("POST", "/fs/list", { path });
    }
    fsMkdir(path, { recursive = true } = {}) {
        return this.call("POST", "/fs/mkdir", { path, recursive });
    }
    async fsRaw(path, { maxBytes } = {}) {
        const res = await this.request({
            method: "GET",
            maxBytes,
            path: `/fs/raw/${path.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`,
        });
        if (res.status < 200 || res.status >= 300)
            throw Object.assign(Error(`HTTP ${res.status} fs/raw`), { status: res.status });
        return res.body;
    }
    async fsPut(
        destination,
        name,
        bytes,
        {
            mime = "application/octet-stream",
            overwrite = false,
            create_parent = true,
        } = {},
    ) {
        const boundary = `----muse${randomUUID().replace(/-/g, "")}`;
        const field = (k, v) =>
            te.encode(
                `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
            );
        const body = concat(
            field("path", destination),
            field("overwrite", String(overwrite)),
            field("create_parent", String(create_parent)),
            te.encode(
                `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${String(name).replace(/"/g, "_")}"\r\nContent-Type: ${mime}\r\n\r\n`,
            ),
            bytes,
            te.encode(`\r\n--${boundary}--\r\n`),
        );
        const res = await this.request({
            method: "POST",
            path: "/fs/upload",
            headers: {
                "Content-Type": `multipart/form-data; boundary=${boundary}`,
            },
            body,
        });
        const text = td.decode(res.body);
        if (res.status < 200 || res.status >= 300)
            throw Error(`HTTP ${res.status} fs/upload: ${text.slice(0, 300)}`);
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    // ---------- chat ----------
    // extra: {after_stream_seq?, after_chat_event_seq?} to resume after reconnecting
    subscribe(
        {
            session_id,
            capabilities = ["delta_stream", "chat_cancel"],
            after_stream_seq,
            after_chat_event_seq,
        } = {},
        handlers = {},
    ) {
        return this.stream(
            {
                path: "/chat/subscribe",
                body: JSON.stringify({
                    ...(session_id ? { session_id } : {}),
                    capabilities,
                    ...(after_stream_seq != null ? { after_stream_seq } : {}),
                    ...(after_chat_event_seq != null
                        ? { after_chat_event_seq }
                        : {}),
                }),
            },
            handlers,
        );
    }

    // input: {session_id?, message} or {session_id?, items:[...]} -> ack {channel,message_id,reply_to_message_id,session_id,...}
    async chatStream(input, { signal } = {}) {
        const res = await this.request({
            method: "POST",
            path: "/chat/stream",
            signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                capabilities: ["delta_stream", "chat_cancel"],
                ...input,
            }),
        });
        const text = td.decode(res.body);
        if (res.status < 200 || res.status >= 300)
            throw Error(
                `chat.stream HTTP ${res.status}: ${text.slice(0, 200)}`,
            );
        const parse = (s) => {
            try {
                return JSON.parse(s);
            } catch {
                return null;
            }
        };
        let ack = parse(text);
        if (!ack)
            for (const line of text.split(/\r?\n/)) {
                const v = parse(line);
                if (v) {
                    ack = v;
                    break;
                }
            }
        return ack ?? {};
    }

    // One-shot chat. Sends /chat/stream first (a new session_id UUID is created by the server as a thread),
    // then subscribes to that session and collects deltas until the matching delta.message_done.
    async chat(
        message,
        {
            session_id,
            capabilities,
            onText,
            onMessage,
            timeoutMs = 180000,
            signal,
            items,
            reconnect,
        } = {},
    ) {
        if (signal?.aborted)
            throw Object.assign(Error("aborted"), { code: "aborted" });
        let ack = null,
            sid = null,
            sub = null,
            aborted = false,
            wake = null;
        const abortError = () => Object.assign(Error("aborted"), { code: "aborted" });
        let rejectAbort;
        const abortedWait = new Promise((_, reject) => { rejectAbort = reject; });
        abortedWait.catch(() => {});
        const whileActive = (work) => Promise.race([work, abortedWait]);
        let currentClient = this;
        const turnController = new AbortController();
        const abort = () => {
            aborted = true;
            turnController.abort(abortError());
            rejectAbort(abortError());
            sub?.abort();
            wake?.();
        };
        signal?.addEventListener("abort", abort, { once: true });
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            abort();
        }, timeoutMs);
        const requestStarted = Date.now();
        try {
            ack = await this.chatStream({
                ...(session_id ? { session_id } : {}),
                ...(items ? { items } : { message }),
                ...(capabilities ? { capabilities } : {}),
            }, { signal: turnController.signal });
            sid = ack?.session_id ?? session_id ?? null;
            if (aborted || signal?.aborted)
                throw Object.assign(Error("aborted"), { code: "aborted" });
            const since = requestStarted - 1500;
            const queue = [];
            let subscriptionError = null;
            let resumed = false;
            let streamSeq = 0;
            let chatEventSeq = 0;
            let allTextHasCursor = true;
            const seenText = new Set();
            const sequence = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;
            const openSubscription = async (cursor = {}) => {
                subscriptionError = null;
                const current = currentClient.subscribe(
                    { session_id: sid ?? undefined, capabilities, ...cursor },
                    { onRecord(r) {
                        if (sub !== current) return;
                        queue.push(r);
                        wake?.();
                    } },
                );
                sub = current;
                const stopped = (error) => {
                    if (sub !== current || aborted) return;
                    subscriptionError = error;
                    wake?.();
                };
                current.done.then(
                    () => stopped(Object.assign(Error("Upstream subscription ended"), { code: "subscription_ended" })),
                    stopped,
                );
                const h = await whileActive(current.head);
                if (h.status < 200 || h.status >= 300)
                    throw Object.assign(Error("subscribe HTTP " + h.status), { status: h.status });
            };
            try {
                await openSubscription();
            } catch (e) {
                if (aborted || e.status) throw e;
                subscriptionError = e;
            }
            let text = "";
            let currentId = null;
            let currentAgent = null;
            let msgText = "";
            let status = null;
            let done = null;
            let online = false;
            let lastDoneAt = 0;
            let fromHistory = false;
            const recoverHistory = async () => {
                const hist = await whileActive(currentClient.history({
                    session_id: sid,
                    limit: 40,
                    transcript_mode: "messages",
                    max_bytes: 4194304,
                }, { timeoutMs: 4000, signal: turnController.signal }).catch(() => null));
                if (aborted) throw abortError();
                if (queue.length) return false;
                const hit = historyReply(hist, ack?.message_id, sid);
                if (!hit || !hit.text.startsWith(text)) return false;
                status = hit.status;
                text = hit.text;
                fromHistory = true;
                return true;
            };
            const resources = [];
            const addResources = (list) => {
                for (const x of list ?? []) {
                    const key =
                        x?.metadata ??
                        x?.label ??
                        x?.resource_id ??
                        JSON.stringify(x);
                    if (
                        resources.some(
                            (y) =>
                                (y?.metadata ??
                                    y?.label ??
                                    y?.resource_id ??
                                    JSON.stringify(y)) === key,
                        )
                    )
                        continue;
                    resources.push(x);
                }
            };
            const canRecover = Boolean(sid && ack?.message_id);
            const nextHistoryCheck = () => Math.max(since + 12000, Date.now() + 4000);
            let checkAt = canRecover ? nextHistoryCheck() : Infinity;
            const appendChunk = (chunk, key) => {
                if (key) {
                    if (seenText.has(key)) return;
                    seenText.add(key);
                    if (seenText.size > 4096) seenText.delete(seenText.values().next().value);
                } else allTextHasCursor = false;
                if (canRecover) checkAt = nextHistoryCheck();
                text += chunk;
                msgText += chunk;
                onText?.(chunk);
            };
            for (;;) {
                for (const rec of queue) {
                    if (rec?.type !== "event") continue;
                    const p = rec.payload ?? {};
                    const replyToAck =
                        ack?.message_id &&
                        p.reply_to_message_id === ack.message_id;
                    if (
                        typeof rec.ts_ms === "number" &&
                        rec.ts_ms < since &&
                        !replyToAck
                    )
                        continue;
                    if (sid && p.session_id && p.session_id !== sid) continue;
                    const recStreamSeq = sequence(rec.seq ?? p.seq);
                    streamSeq = Math.max(streamSeq, recStreamSeq);
                    if (rec.event === "message.user" || rec.event === "message.assistant")
                        chatEventSeq = Math.max(chatEventSeq, sequence(p.seq));
                    else if (String(rec.event ?? "").startsWith("delta."))
                        chatEventSeq = Math.max(chatEventSeq, sequence(p.chat_event_seq ?? p.message_seq));
                    if (rec.event === "agent.status") {
                        if (p.activity_code === "online") online = true;
                        continue;
                    }
                    if (
                        !String(rec.event ?? "").startsWith("delta.") &&
                        rec.event !== "message.user"
                    )
                        continue;
                    if (ack?.message_id && p.reply_to_message_id && !replyToAck) continue;
                    if (
                        rec.event === "delta.presentation" ||
                        rec.event === "delta.presentation_update"
                    ) {
                        addResources(presentationResources(p));
                        // Main-chat links can have their own message ID between text chunks.
                        const inline = p.transcript_surface === "main_chat" && currentAgent && p.agent_id === currentAgent;
                        if (p.kind !== "external_link" || !currentId || done || (!inline && p.message_id !== currentId)) continue;
                        const link = externalLink(p);
                        if (!link || msgText.endsWith(link)) continue;
                        const prefix = /[:—–]$/.test(msgText) ? " " : "";
                        appendChunk(prefix + link, JSON.stringify([currentId, "link", p.id ?? link]));
                        continue;
                    }
                    if (rec.event === "delta.message_start") {
                        const id = p.message_id ? String(p.message_id) : null;
                        if (id && id !== currentId) {
                            currentId = id;
                            currentAgent = p.agent_id ?? null;
                            msgText = "";
                            done = null;
                            lastDoneAt = 0;
                            online = false;
                        }
                        continue;
                    }
                    if (rec.event === "delta.text_append") {
                        if (
                            currentId &&
                            p.message_id &&
                            p.message_id !== currentId
                        )
                            continue;
                        const t = String(p.text ?? "");
                        if (t) {
                            const id = p.message_id ?? currentId;
                            const key = id && Number.isSafeInteger(p.chunk_index) && p.chunk_index >= 0
                                ? JSON.stringify([id, "chunk", p.chunk_index])
                                : recStreamSeq ? JSON.stringify([id, "stream", recStreamSeq]) : null;
                            appendChunk(t, key);
                        }
                        continue;
                    }
                    if (rec.event === "delta.message_done") {
                        if (
                            currentId &&
                            p.message_id &&
                            p.message_id !== currentId
                        )
                            continue;
                        if (
                            !currentId &&
                            ack?.message_id &&
                            p.reply_to_message_id &&
                            p.reply_to_message_id !== ack.message_id
                        )
                            continue;
                        status = p.status ?? "completed";
                        done = rec;
                        lastDoneAt = Date.now();
                        addResources(p.resources);
                        const full = transcriptText(p);
                        if (full && (!text || full.startsWith(text))) {
                            const extra = full.slice(text.length);
                            if (extra) {
                                text += extra;
                                msgText += extra;
                                onText?.(extra);
                            }
                        } else if (full && full.endsWith(text)) {
                            text = full;
                        }
                        onMessage?.(msgText, {
                            message_id: currentId,
                            status,
                            payload: p,
                            text,
                        });
                    }
                }
                // Release consumed events, including any large transcript payloads.
                queue.length = 0;
                const finishAt = done ? lastDoneAt + 8000 : Infinity;
                if (done && (online || Date.now() >= finishAt)) break;
                if (aborted || signal?.aborted)
                    throw Object.assign(Error("aborted"), { code: "aborted" });
                if (subscriptionError) {
                    const cause = subscriptionError;
                    if (!sid || !ack?.message_id) throw cause;
                    if (!reconnect || resumed) {
                        if (currentClient.ws?.readyState === 1 && await recoverHistory()) break;
                        throw cause;
                    }
                    resumed = true;
                    const previous = sub;
                    sub = null;
                    previous?.abort();
                    currentClient = await whileActive(reconnect(currentClient));
                    // Without a reliable cursor, use only a final history reply for this message.
                    if (text && (!allTextHasCursor || (!streamSeq && !chatEventSeq))) {
                        if (await recoverHistory()) break;
                        throw cause;
                    }
                    await openSubscription({
                        after_stream_seq: streamSeq,
                        after_chat_event_seq: chatEventSeq,
                    });
                    continue;
                }
                // The final event can arrive before the subscription is ready.
                if (Date.now() >= checkAt) {
                    if (await recoverHistory()) break;
                    checkAt = nextHistoryCheck();
                    if (queue.length || subscriptionError) continue;
                }
                // Records, disconnection and cancellation wake us directly.
                await new Promise((resolve) => {
                    const deadline = Math.min(finishAt, checkAt);
                    let timer;
                    wake = () => {
                        clearTimeout(timer);
                        wake = null;
                        resolve();
                    };
                    if (Number.isFinite(deadline))
                        timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
                });
            }
            return {
                text,
                message_id: ack?.message_id ?? null,
                session_id: sid,
                status: status ?? "completed",
                ack,
                done: done ?? null,
                resources,
                from_history: fromHistory || undefined,
            };
        } catch (e) {
            if (ack?.message_id)
                currentClient.cancel({
                    session_id: sid ?? undefined,
                    message_id: ack.message_id,
                }).catch(() => {});
            if (timedOut || (!ack && e.code === "request_timeout")) {
                throw Object.assign(Error(ack
                    ? "Muse accepted the message but the reply timed out"
                    : "Muse did not acknowledge the message before timeout"), {
                    code: "chat_timeout",
                    turnAccepted: Boolean(ack),
                });
            }
            if (aborted || signal?.aborted) throw abortError();
            if (ack) e.turnAccepted = true;
            throw e;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            sub?.abort();
        }
    }

    close() {
        this.err ??= Error("closed");
        this.ws?.close();
    }
}

function qs(obj) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(obj))
        if (v != null) p.set(k, String(v));
    const s = p.toString();
    return s ? `?${s}` : "";
}

function externalLink(p) {
    const url = p.data?.url;
    if (typeof url !== "string" || !/^https?:\/\//i.test(url) || /[\s<>]/.test(url)) return "";
    const parsed = URL.parse(url);
    return parsed && !parsed.username && !parsed.password ? url : "";
}

// Image/video resources from delta.presentation use the same shape as
// delta.message_done.resources.
function presentationResources(p) {
    const out = [];
    const imgs = Array.isArray(p?.data?.images) ? p.data.images : [];
    for (const img of imgs) {
        const rawPath = typeof img?.path === "string" ? img.path : "";
        const path = rawPath.replace(/^sandbox:\/\//, "");
        if (!path) continue;
        const mime = img.mime ?? img.mime_type ?? "image/webp";
        out.push({
            kind: "image",
            label: img.label ?? "",
            mime_type: mime,
            metadata: JSON.stringify({
                path,
                width: img.width ?? null,
                height: img.height ?? null,
                mime_type: mime,
            }),
        });
    }
    const videos = Array.isArray(p?.data?.videos) ? p.data.videos : [];
    for (const vid of videos) {
        const rawPath = typeof vid?.path === "string" ? vid.path : "";
        const path = rawPath.replace(/^sandbox:\/\//, "");
        if (!path) continue;
        const mime = vid.mime ?? vid.mime_type ?? "video/mp4";
        out.push({
            kind: "video",
            label: vid.label ?? "",
            mime_type: mime,
            metadata: JSON.stringify({
                path,
                duration_ms: vid.duration_ms ?? null,
                byte_len: vid.byte_len ?? null,
                width: vid.width ?? null,
                height: vid.height ?? null,
                mime_type: mime,
            }),
        });
    }
    if (!out.length && typeof p?.image_path === "string" && p.image_path) {
        const path = p.image_path.replace(/^sandbox:\/\//, "");
        if (path)
            out.push({
                kind: "image",
                mime_type: "image/webp",
                metadata: JSON.stringify({ path }),
            });
    }
    return out;
}

// Find the assistant reply in /chat/history for a specific user message ID.
function historyReply(hist, replyTo, sessionId) {
    const evs = hist?.chat_events ?? hist?.events ?? [];
    for (let i = evs.length - 1; i >= 0; i--) {
        const event = evs[i];
        if (!event) continue;
        const payload = event.payload ?? event;
        const role = payload.role ?? event.role;
        if (role ? role !== "assistant" && role !== "muse" : event.event_name !== "message.assistant")
            continue;
        const sid = payload.session_id ?? event.session_id;
        if (sid && sid !== sessionId) continue;
        if (!replyTo || (payload.reply_to_message_id ?? event.reply_to_message_id) !== replyTo)
            continue;
        const status = payload.status ?? event.status;
        if (status === "streaming" || status === "in_progress") continue;
        const content = payload.content ?? payload.display_text ?? event.content;
        const text =
            typeof content === "string"
                ? content
                : Array.isArray(content)
                  ? content
                        .map((c) =>
                            typeof c === "string"
                                ? c
                                : c?.type === "text"
                                  ? String(c.text ?? "")
                                  : "",
                        )
                        .filter(Boolean)
                        .join("")
                  : "";
        if (text)
            return {
                text,
                status: status === "failed" ? "failed" : "completed",
            };
    }
    return null;
}

// Full assistant text from a delta.message_done payload (transcript.messages[].content[].text).
function transcriptText(payload) {
    const msgs = payload?.transcript?.messages;
    if (!Array.isArray(msgs)) return "";
    return msgs
        .flatMap((m) => (Array.isArray(m?.content) ? m.content : []))
        .filter((c) => c?.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("");
}

// ---------- node: register-capabilities + client.invoke ----------
const ENDPOINT_COMMAND = "browser.endpoint.v1";
export class MuseNode {
    // opts: { clientId?, displayName?, modelId?, version?, runtimeIncarnation?, linkNonce?, handlers?: {[method]: async (params, ctx) => result} }
    constructor(client, opts = {}) {
        this.client = client;
        this.clientId = opts.clientId ?? `chrome-ext.${randomUUID()}`;
        this.linkNonce =
            opts.linkNonce ??
            Buffer.from(getRandomValues(new Uint8Array(32))).toString(
                "base64url",
            );
        this.runtimeIncarnation = opts.runtimeIncarnation ?? randomUUID();
        this.displayName = opts.displayName ?? "Chrome";
        this.modelId = opts.modelId ?? "Chrome";
        this.version = opts.version ?? "2.1.113";
        this.handlers = opts.handlers ?? {};
        this.registered = false;
        this.sub = null;
    }
    payload({
        wakePushEndpoint = null,
        wakePushStatus = "unsupported",
        connectionGeneration = 1,
    } = {}) {
        return {
            client_id: this.clientId,
            platform: "chrome_extension",
            display_name: this.displayName,
            version: this.version,
            enabled_permissions: [],
            link_nonce: this.linkNonce,
            device_metadata: {
                device_family: "chrome",
                model_id: this.modelId,
                is_wakeup_supported: wakePushEndpoint != null,
                delivery_app: "chrome_extension",
                metadata: {
                    browser_endpoint_protocol_revision: "2",
                    browser_harness_kind: "core_sdk",
                    browser_harness_version: "2",
                    browser_endpoint_runtime_incarnation:
                        this.runtimeIncarnation,
                    browser_endpoint_connection_generation:
                        String(connectionGeneration),
                    browser_endpoint_capacity: "10",
                    browser_endpoint_max_targets_per_task: "10",
                    action_boundary_consent_supported: "true",
                    browser_endpoint_presentation_capture: "true",
                    browser_endpoint_reregistered_task_ids: "true",
                    browser_endpoint_client_enabled: "true",
                    browser_endpoint_client_default: "true",
                    browser_endpoint_wake_push:
                        wakePushEndpoint == null ? "false" : "true",
                    browser_endpoint_web_push_endpoint: wakePushEndpoint ?? "",
                    browser_endpoint_web_push_status: wakePushStatus,
                },
            },
            capabilities: {
                data_sources: {},
                device_commands: {
                    [ENDPOINT_COMMAND]: {
                        timeout_ms: 120000,
                        supports_background_execution: true,
                    },
                },
                hatch_app_commands: {},
            },
        };
    }
    async _post(path, body) {
        const r = await this.client.call("POST", path, body);
        if (
            !r ||
            typeof r !== "object" ||
            r.ok === false ||
            Object.hasOwn(r, "error")
        )
            throw Error(`route refused: ${path}`);
        return r.ok === true ? r.result : r;
    }
    async register(opts = {}) {
        const result = await this._post(
            "/client/register-capabilities",
            this.payload(opts),
        );
        this.registered = true;
        return result;
    }
    // Subscribe node channel, get events incl. client.invoke. Returns {head, done, abort, stop()}.
    listen({ onEvent, onInvoke } = {}) {
        const sub = this.client.stream(
            {
                method: "POST",
                path: "/chat/subscribe",
                body: "{}",
                timeoutMs: 0,
            },
            {
                onRecord: (rec) => {
                    if (rec?.type !== "event") return;
                    const { event, payload } = rec;
                    if (event === "client.invoke")
                        return this._handleInvoke(payload, onInvoke);
                    return onEvent?.(event, payload);
                },
            },
        );
        this.sub = sub;
        return sub;
    }
    async _handleInvoke(payload, onInvoke) {
        if (!payload || payload.command_id !== ENDPOINT_COMMAND) return;
        const invoke_id = payload.invoke_id;
        if (
            typeof invoke_id !== "string" ||
            invoke_id.length < 1 ||
            invoke_id.length > 256
        )
            return;
        let params = null;
        try {
            params = JSON.parse(
                typeof payload.params_json === "string" && payload.params_json
                    ? payload.params_json
                    : "{}",
            );
        } catch {}
        const requestId = typeof params?.id === "string" ? params.id : null;
        const method =
            typeof params?.method === "string" ? params.method : null;
        const key = `${method} ${requestId ?? "?"}`;
        const handler = this.handlers[method] ?? onInvoke;
        if (!requestId)
            return this._result(invoke_id, false, {
                code: "invalid_arguments",
                message: "Invalid browser request identity.",
            });
        if (typeof handler !== "function") {
            return this._result(invoke_id, false, {
                code: "unavailable",
                message: `No handler for ${method}`,
            });
        }
        try {
            const result = await handler(params?.params ?? {}, {
                method,
                id: requestId,
                timeoutMs: payload.timeout_ms ?? 30000,
                invoke_id,
                raw: params,
            });
            return this._result(
                invoke_id,
                true,
                JSON.stringify({ id: requestId, result }),
            );
        } catch (e) {
            const code =
                typeof e?.code === "string" &&
                /^[a-z0-9_.-]{1,64}$/i.test(e.code)
                    ? e.code
                    : "handler_failed";
            return this._result(invoke_id, false, {
                code,
                message: String(e?.message ?? e),
            });
        }
    }
    _result(invoke_id, ok, payloadOrError) {
        const body = ok
            ? { invoke_id, ok: true, payload_json: payloadOrError }
            : { invoke_id, ok: false, error: payloadOrError };
        return this._post("/client/invoke-result", body).catch(() => {});
    }
}

// ---------- web APIs (cookie HTTPS, origin muse.ai) ----------
function hex(buf) {
    return [...new Uint8Array(buf)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}
// POST /api/hatch/browser-blocklist/filter -> {version, url?, sha256?, size?}; download+verify if url.
// returns {kind:"filter", version, bytes} | {kind:"unchanged", version} | {kind:"signedOut"} | {kind:"failed", code}
export async function fetchBlocklist({ cookie, origin = ORIGIN, have } = {}) {
    const base = {
        method: "POST",
        credentials: undefined,
        headers: {
            "Content-Type": "application/json",
            ...(cookie ? { Cookie: cookie } : {}),
        },
    };
    const fail = (code) => ({ kind: "failed", code });
    let res;
    try {
        res = await proxyFetch(`${origin}/api/hatch/browser-blocklist/filter`, {
            ...base,
            body: JSON.stringify(have == null ? {} : { have }),
            redirect: "error",
            signal: AbortSignal.timeout(60000),
        });
    } catch {
        return fail("filter_transport_error");
    }
    if (res.status === 401) return { kind: "signedOut" };
    if (res.status === 404) return fail("filter_off");
    if (!res.ok) return fail(`filter_http_${res.status}`);
    let meta;
    try {
        meta = JSON.parse(await res.text());
    } catch {
        return fail("filter_malformed");
    }
    if (typeof meta?.version !== "string" || !meta.version)
        return fail("filter_malformed");
    if (meta.url == null)
        return meta.version === have
            ? { kind: "unchanged", version: meta.version }
            : fail("filter_malformed");
    if (
        typeof meta.url !== "string" ||
        !/^https?:\/\//.test(meta.url) ||
        typeof meta.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(meta.sha256) ||
        !Number.isSafeInteger(meta.size) ||
        !(meta.size > 0)
    )
        return fail("filter_malformed");
    if (meta.size > 32 * 1024 * 1024) return fail("filter_size");
    let body;
    try {
        const r = await proxyFetch(meta.url, {
            redirect: "follow",
            signal: AbortSignal.timeout(60000),
        });
        if (!r.ok) return fail(`filter_cdn_http_${r.status}`);
        body = new Uint8Array(await r.arrayBuffer());
    } catch {
        return fail("filter_transport_error");
    }
    if (body.length !== meta.size) return fail("filter_digest");
    const digest = hex(await crypto.subtle.digest("SHA-256", body));
    if (digest !== meta.sha256) return fail("filter_digest");
    return { kind: "filter", version: meta.version, bytes: body };
}
// POST /api/hatch/browser-blocklist/check with opaque binary payload (built by WASM core), returns binary answer.
export async function checkBlocklist({
    cookie,
    origin = ORIGIN,
    payload = new Uint8Array(),
} = {}) {
    const res = await proxyFetch(`${origin}/api/hatch/browser-blocklist/check`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            ...(cookie ? { Cookie: cookie } : {}),
        },
        body: payload,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
    });
    if (res.status !== 200) throw Error(`blocklist_check_http_${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
}

// cookie.txt accepts one Cookie header per line, "#" comments, optional "label | cookie", or a JSON array.
export function parseCookieLines(raw) {
    const text = String(raw ?? "")
        .replace(/^\uFEFF/, "")
        .trim();
    if (text.startsWith("[")) {
        try {
            return JSON.parse(text)
                .map((x) => (typeof x === "string" ? x : x?.cookie))
                .filter((s) => typeof s === "string" && s.includes("="));
        } catch {
            return [];
        }
    }
    return text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("#"))
        .map((line) => {
            const m = line.match(/^([\w.-]+)\s*\|\s*(.+)$/);
            return m && m[2].includes("=") ? m[2].trim() : line;
        })
        .filter((s) => s.includes("="));
}

export function parseCookies(raw) {
    return parseCookieLines(raw);
}

// ---------- CLI ----------
if (process.argv[1]?.endsWith("muse-client.mjs")) {
    const args = process.argv.slice(2);
    const flag = (name) => {
        const i = args.indexOf(`--${name}`);
        return i >= 0 ? args[i + 1] : undefined;
    };
    const pos = args.filter(
        (a, i) =>
            !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")),
    );
    const [cmd = "identity", ...rest] = pos;
    const cookie =
        flag("cookie") ??
        process.env.MUSE_COOKIE ??
        (flag("cookie-file")
            ? parseCookieLines(await readFile(flag("cookie-file"), "utf8"))[0]
            : null);
    const json = (v) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
    const kv = (list) =>
        Object.fromEntries(
            list
                .filter((x) => x.includes("="))
                .map((x) => [
                    x.slice(0, x.indexOf("=")),
                    x.slice(x.indexOf("=") + 1),
                ]),
        );
    if (!cookie) {
        console.error(
            "usage: MUSE_COOKIE='session=...' node muse-client.mjs <command> [args]",
        );
        console.error(
            "  identity | sessions | session <id> | history [session_id] [k=v..] | history-window ... | ping | runtime | version | wake-key",
        );
        console.error(
            "  chat [session_id|-] <text...> [--json] | subscribe [session_id] | cancel <message_id> [session_id]",
        );
        console.error(
            "  get <path> | post <path> [json] | fs-get <path> <localFile> | fs-put <remotePath> <localFile>",
        );
        console.error(
            "  blocklist [haveVersion] | node [--display Name] [--model Name]",
        );
        process.exit(1);
    }
    try {
        const creds = await pair({ cookie });
        console.error(`[pair] vmId=${creds.vmId}`);
        const c = await new MuseClient(creds).connect();
        console.error("[noise] connected");
        const out = (v) =>
            typeof v === "string"
                ? process.stdout.write(v.endsWith("\n") ? v : `${v}\n`)
                : json(v);
        if (cmd === "identity") out(await c.identity());
        else if (cmd === "sessions") out(await c.sessions());
        else if (cmd === "session") out(await c.session(rest[0]));
        else if (cmd === "history") out(await c.history(kv(rest)));
        else if (cmd === "history-window") out(await c.historyWindow(kv(rest)));
        else if (cmd === "ping") out(await c.ping());
        else if (cmd === "runtime") out(await c.runtimeState());
        else if (cmd === "version") out(await c.version());
        else if (cmd === "wake-key") out(await c.wakeKey());
        else if (cmd === "cancel")
            out(await c.cancel({ message_id: rest[0], session_id: rest[1] }));
        else if (cmd === "get") out(await c.call("GET", rest[0]));
        else if (cmd === "post")
            out(await c.call("POST", rest[0], rest[1] ?? "{}"));
        else if (cmd === "fs-get")
            (await writeFile(rest[1], await c.fsRaw(rest[0])),
                console.error(`saved ${rest[1]}`));
        else if (cmd === "fs-put") {
            const bytes = new Uint8Array(await readFile(rest[1]));
            out(
                await c.fsPut(rest[0], rest[1].split(/[\\/]/).pop(), bytes, {
                    mime: flag("mime") ?? "application/octet-stream",
                }),
            );
        } else if (cmd === "blocklist") {
            const r = await fetchBlocklist({ cookie, have: rest[0] });
            if (r.bytes)
                console.error(
                    `bytes=${r.bytes.length} sha256=${hex(await crypto.subtle.digest("SHA-256", r.bytes))}`,
                );
            delete r.bytes;
            out(r);
        } else if (cmd === "node") {
            const node = new MuseNode(c, {
                displayName: flag("display") ?? "Chrome",
                modelId: flag("model") ?? "Chrome on Windows",
                handlers: {},
            });
            process.stderr.write(
                `[node] client_id=${node.clientId} runtime=${node.runtimeIncarnation}\n`,
            );
            try {
                out(await node.register());
                process.stderr.write(
                    "[node] registered; listening (Ctrl+C to stop)\n",
                );
            } catch (e) {
                console.error(
                    `[node] register failed: ${e.message}; listening anyway`,
                );
            }
            const sub = node.listen({
                onEvent: (event, payload) =>
                    console.error(
                        `[event] ${event} ${JSON.stringify(payload).slice(0, 200)}`,
                    ),
                onInvoke: async (params, ctx) => {
                    console.error(`[invoke] ${ctx.method} id=${ctx.id}`);
                    throw Object.assign(
                        Error("Node CLI has no browser handlers"),
                        { code: "unavailable" },
                    );
                },
            });
            const h = await sub.head;
            if (h.status < 200 || h.status >= 300)
                throw Error(`subscribe HTTP ${h.status}`);
            await sub.done;
        } else if (cmd === "subscribe") {
            const sub = c.subscribe(
                { session_id: rest[0] },
                {
                    onRecord: (r) =>
                        process.stdout.write(`${JSON.stringify(r)}\n`),
                },
            );
            const h = await sub.head;
            if (h.status < 200 || h.status >= 300)
                throw Error(`subscribe HTTP ${h.status}`);
            await sub.done;
        } else if (cmd === "chat") {
            let session_id = flag("session");
            if (rest[0] === "-") rest.shift();
            else if (
                rest[0] &&
                /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
                    rest[0],
                )
            )
                session_id = rest.shift();
            const message = rest.join(" ");
            if (!message) throw Error("chat needs a message");
            const r = await c.chat(message, {
                session_id,
                onText: args.includes("--json")
                    ? undefined
                    : (t) => process.stdout.write(t),
            });
            if (args.includes("--json")) json(r);
            else
                (process.stdout.write("\n"),
                    console.error(
                        `[message_id=${r.message_id ?? "?"} status=${r.status ?? "?"}]`,
                    ));
        } else throw Error(`unknown command: ${cmd}`);
        c.close();
        process.exit(0);
    } catch (e) {
        console.error(`error: ${e.message}`);
        process.exit(1);
    }
}
