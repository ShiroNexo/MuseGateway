import "../config/settings.mjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const genKey = () => `muse-${randomBytes(24).toString("base64url")}`;
const API_KEYS = (process.env.MUSE_API_KEYS ?? process.env.MUSE_API_KEY ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
export const GENERATED_KEY = API_KEYS.length ? null : genKey();
export const KEYS = API_KEYS.length ? API_KEYS : [GENERATED_KEY];
const ADMIN_KEY = process.env.MUSE_ADMIN_KEY || KEYS[0];

export const sha = (s) => createHash("sha256").update(s).digest();
const keyHashes = KEYS.map(sha);
const adminHash = sha(ADMIN_KEY);
export function bearer(req) {
    const h = req.headers.authorization ?? "";
    return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}
export function requestOwner(req) {
    const token = bearer(req);
    return sha(req.remoteSharedKey ? "remote\0" + token : token).toString("hex");
}
export function authorized(req) {
    const hash = sha(bearer(req));
    return keyHashes.some((key) => timingSafeEqual(hash, key));
}
export const authorizedAdmin = (req) => timingSafeEqual(sha(bearer(req)), adminHash);

export function logKeyId(req) {
    const hash = sha(bearer(req));
    return keyHashes.some((key) => timingSafeEqual(hash, key))
        ? hash.toString("hex", 0, 6)
        : null;
}
