import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv4 } from "node:net";
import { bearer, KEYS, sha } from "./auth.mjs";
import { sendError } from "./http.mjs";

const routes = {
    GET: /^\/v1\/(?:models|threads(?:\/[A-Za-z0-9_.-]+\/history)?|chat\/tasks\/chattask_[a-f0-9]{24}|media\/img_[a-f0-9]{24}\.[a-z0-9]+|audio\/voices)$/,
    POST: /^\/v1\/(?:chat\/completions|responses|images\/generations|tools\/web-search|audio\/speech)$/,
    DELETE: /^\/v1\/chat\/tasks\/chattask_[a-f0-9]{24}$/,
};
const permitted = (method, path) => Object.hasOwn(routes, method) && routes[method].test(path);
const split = (value) => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function remoteConfig(env = process.env) {
    if (env.MUSE_REMOTE_ENABLED !== "1") return null;
    const host = env.MUSE_REMOTE_HOST || "0.0.0.0";
    const port = Number(env.MUSE_REMOTE_PORT ?? 18611);
    const allowedIPs = new Set(split(env.MUSE_REMOTE_IPS));
    const dedicatedKeys = split(env.MUSE_REMOTE_API_KEYS);
    const origins = new Set(split(env.MUSE_REMOTE_ORIGINS));
    if (!isIPv4(host) || !Number.isInteger(port) || port < 1 || port > 65535)
        throw Error("Remote listener requires an IPv4 address and a valid port");
    if ([...allowedIPs].some((ip) => !isIPv4(ip) || ip === "0.0.0.0"))
        throw Error("MUSE_REMOTE_IPS must list valid client IPv4 addresses");
    if (dedicatedKeys.some((k) => !/^[A-Za-z0-9_+\/=-]{32,256}$/.test(k) ||
        KEYS.includes(k) || k === env.MUSE_ADMIN_KEY))
        throw Error("MUSE_REMOTE_API_KEYS must contain dedicated remote keys of at least 32 characters");
    const keys = dedicatedKeys.length ? dedicatedKeys : KEYS;
    const address = env.MUSE_REMOTE_BASE?.trim();
    const base = address ? URL.parse(address) : null;
    if (address && (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password ||
        base.pathname !== "/" || base.search || base.hash))
        throw Error("MUSE_REMOTE_BASE must be the HTTP or HTTPS origin clients use");
    for (const origin of origins)
        if (URL.parse(origin)?.origin !== origin || !/^https?:\/\//.test(origin))
            throw Error("MUSE_REMOTE_ORIGINS must list exact HTTP or HTTPS origins");
    return { host, port, base: base?.origin, allowedIPs, keys, origins };
}

function requestOrigin(req) {
    const host = req.headers.host ?? "";
    if (!/^(?:[A-Za-z0-9.-]+|\[[a-fA-F0-9:]+\])(?::\d{1,5})?$/.test(host)) return null;
    return URL.parse("http://" + host)?.origin ?? null;
}

export function createRemotePolicy(config) {
    const hashes = config.keys.map(sha);
    const shared = config.keys.map((key) => KEYS.includes(key));
    const signingKey = randomBytes(32);
    const buckets = { ip: new Map(), key: new Map() };
    const overflow = Symbol("overflow");
    let nextCleanup = 0;
    let active = 0;
    let lastDeniedAt = -Infinity;
    const signature = (name, expiry) =>
        createHmac("sha256", signingKey).update(name).update("\n").update(expiry).digest("hex");
    const now = () => Date.now();
    function take(map, id, limit) {
        const time = now();
        let entry = map.get(id);
        if (!entry || time - entry.started >= 60000)
            map.set(id, entry = { started: time, count: 0 });
        return ++entry.count <= limit;
    }
    function takeIP(ip) {
        const time = now();
        if (time >= nextCleanup) {
            nextCleanup = time + 60000;
            for (const [source, entry] of buckets.ip) {
                if (time - entry.started >= 60000) buckets.ip.delete(source);
            }
        }
        const id = buckets.ip.size < 4096 || buckets.ip.has(ip) ? ip : overflow;
        return take(buckets.ip, id, 120);
    }
    function reject(req, res, status, reason) {
        if (now() - lastDeniedAt >= 1000) {
            lastDeniedAt = now();
            console.warn(JSON.stringify({ event: "remote_request_denied", status, reason, ip: req.socket.remoteAddress }));
        }
        if (status === 429) res.setHeader("Retry-After", "60");
        return sendError(res, status, reason);
    }
    return {
        mediaUrl(name, req) {
            const expiry = String(Math.floor(now() / 1000) + 900);
            return `${req.remoteOrigin}/v1/media/${name}?expires=${expiry}&sig=${signature(name, expiry)}`;
        },
        admit(req, res, url) {
            const ip = req.socket.remoteAddress;
            if (config.allowedIPs.size && !config.allowedIPs.has(ip))
                return reject(req, res, 403, "Client IP is not allowed");
            if (!takeIP(ip)) return reject(req, res, 429, "IP request limit reached");
            const method = req.method === "OPTIONS" ? req.headers["access-control-request-method"] : req.method;
            if (!permitted(method, url.pathname)) return reject(req, res, 404, "Route unavailable");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Referrer-Policy", "no-referrer");
            res.setHeader("Vary", "Origin");
            req.remoteOrigin = config.base ?? requestOrigin(req);
            if (!req.remoteOrigin) return reject(req, res, 400, "Invalid Host header");
            const origin = req.headers.origin;
            if (origin && origin !== req.remoteOrigin && !config.origins.has(origin))
                return reject(req, res, 403, "Origin is not allowed");
            if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
            if (req.method === "OPTIONS") return true;
            if (url.pathname.startsWith("/v1/media/")) {
                const expiry = url.searchParams.get("expires") ?? "";
                const sig = url.searchParams.get("sig") ?? "";
                const name = url.pathname.split("/").at(-1);
                if (!/^\d{10}$/.test(expiry) || Number(expiry) <= Math.floor(now() / 1000) ||
                    !/^[a-f0-9]{64}$/.test(sig) ||
                    !timingSafeEqual(Buffer.from(sig), Buffer.from(signature(name, expiry))))
                    return reject(req, res, 404, "Unknown media");
            } else {
                const presented = sha(bearer(req));
                const key = hashes.findIndex((hash) => timingSafeEqual(hash, presented));
                if (key < 0) return reject(req, res, 401, "Invalid API key");
                req.remoteKeyId = presented.toString("hex", 0, 6);
                req.remoteSharedKey = shared[key];
                if (!take(buckets.key, key, 60)) return reject(req, res, 429, "API key request limit reached");
            }
            if (active >= 8) return reject(req, res, 429, "Remote concurrency limit reached");
            active++;
            function release() {
                res.off("finish", release);
                res.off("close", release);
                active--;
            }
            res.once("finish", release);
            res.once("close", release);
            return true;
        },
    };
}
