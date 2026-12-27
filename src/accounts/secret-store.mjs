import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";

export function normalizeEncryptionKey(raw) {
    const value = String(raw ?? "").trim();
    if (!value) return null;
    if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, "hex");
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const base64 = Buffer.from(normalized, "base64");
    if (base64.length === 32) return base64;
    throw Error(
        "MUSE_COOKIE_ENCRYPTION_KEY must be a 32-byte key encoded as base64 or 64-character hex",
    );
}

export function isEncryptedSecret(value) {
    return typeof value === "string" && value.startsWith(PREFIX);
}

export function encryptSecret(plaintext, key) {
    if (!Buffer.isBuffer(key) || key.length !== 32)
        throw Error("cookie encryption key is not configured");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([
        cipher.update(String(plaintext), "utf8"),
        cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${encrypted.toString("base64url")}`;
}

export function decryptSecret(payload, key) {
    if (!isEncryptedSecret(payload))
        throw Error("cookie is not an encrypted secret");
    if (!Buffer.isBuffer(key) || key.length !== 32)
        throw Error("cookie encryption key is not configured");
    const parts = payload.slice(PREFIX.length).split(":");
    if (parts.length !== 3) throw Error("encrypted cookie format is invalid");
    try {
        const decipher = createDecipheriv(
            "aes-256-gcm",
            key,
            Buffer.from(parts[0], "base64url"),
        );
        decipher.setAuthTag(Buffer.from(parts[1], "base64url"));
        return Buffer.concat([
            decipher.update(Buffer.from(parts[2], "base64url")),
            decipher.final(),
        ]).toString("utf8");
    } catch {
        throw Error(
            "failed to decrypt stored cookie; check MUSE_COOKIE_ENCRYPTION_KEY",
        );
    }
}
