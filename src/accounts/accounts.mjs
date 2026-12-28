import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
    decryptSecret,
    encryptSecret,
    isEncryptedSecret,
    normalizeEncryptionKey,
} from "./secret-store.mjs";

const REQUIRED_COOKIES = ["hatch_sess"];
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_COOKIE_LENGTH = 32768;
const MAX_LABEL_LENGTH = 80;
const STORE_VERSION = 2;
const STORE_ENCRYPTION = "aes-256-gcm";
const PROFILE_FIELDS = [
    "email",
    "first_name",
    "last_name",
    "date_of_birth",
    "source",
    "label",
];

function normalizeProfile(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const profile = {};
    for (const key of PROFILE_FIELDS) {
        const value = raw[key];
        if (typeof value !== "string") continue;
        const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
        if (cleaned) profile[key] = cleaned.slice(0, 200);
    }
    return Object.keys(profile).length ? profile : null;
}

const fail = (status, message, code = null) =>
    Object.assign(Error(message), { status, code });

export function parseCookieHeader(raw) {
    if (typeof raw !== "string") throw fail(400, "Cookie must be a string");
    let text = raw.replace(/^\uFEFF/, "").trim();
    text = text.replace(/^cookie\s*:\s*/i, "").trim();
    if (!text) throw fail(400, "Cookie cannot be empty");
    if (text.length > MAX_COOKIE_LENGTH)
        throw fail(400, "cookie terlalu panjang");
    if (CONTROL_RE.test(text))
        throw fail(400, "Cookie cannot contain newlines or control characters");

    const segments = [];
    const names = [];
    const seen = new Set();
    const values = new Map();
    for (const part of text.split(";")) {
        const seg = part.trim();
        if (!seg) continue;
        const eq = seg.indexOf("=");
        if (eq <= 0)
            throw fail(400, "Invalid cookie format. Expected name=value.");
        const name = seg.slice(0, eq).trim();
        const value = seg.slice(eq + 1).trim();
        if (!COOKIE_NAME_RE.test(name))
            throw fail(400, `Invalid cookie name: ${name}`);
        segments.push(`${name}=${value}`);
        if (!seen.has(name)) {
            seen.add(name);
            names.push(name);
        }
        if (value) values.set(name, value);
    }
    if (!segments.length)
        throw fail(400, "Invalid cookie format. Expected name=value.");
    return { cookie: segments.join("; "), names, values };
}

export function normalizeCookie(raw, { requireAuth = true } = {}) {
    const parsed = parseCookieHeader(raw);
    if (requireAuth) {
        for (const name of REQUIRED_COOKIES) {
            if (!parsed.names.includes(name) || !parsed.values.get(name))
                throw fail(
                    400,
                    `Cookie must include ${REQUIRED_COOKIES.map((n) => `${n}=`).join(" and ")}`,
                );
        }
    }
    return parsed.cookie;
}

export function cookieInfo(raw) {
    const text = String(raw ?? "")
        .replace(/^\uFEFF/, "")
        .trim()
        .replace(/^cookie\s*:\s*/i, "");
    const names = [];
    const seen = new Set();
    let count = 0;
    for (const part of text.split(";")) {
        const seg = part.trim();
        if (!seg) continue;
        const eq = seg.indexOf("=");
        if (eq <= 0) continue;
        count += 1;
        const name = seg.slice(0, eq).trim();
        if (!seen.has(name)) {
            seen.add(name);
            names.push(name);
        }
    }
    return {
        count,
        has_sess: seen.has("hatch_sess"),
        has_vml: seen.has("hatch_vml"),
        has_gw: seen.has("hatch_gw"),
    };
}

export function normalizeLabel(raw) {
    if (raw == null || raw === "") throw fail(400, "Label cannot be empty");
    const label = String(raw).trim().replace(/\s+/g, " ");
    if (!label) throw fail(400, "Label cannot be empty");
    if (CONTROL_RE.test(label))
        throw fail(400, "Label cannot contain newlines or control characters");
    if ([...label].length > MAX_LABEL_LENGTH)
        throw fail(400, `label maksimal ${MAX_LABEL_LENGTH} karakter`);
    return label;
}

export class AccountStore {
    constructor(
        file,
        {
            now = () => Date.now(),
            encryptionKey = process.env.MUSE_COOKIE_ENCRYPTION_KEY,
        } = {},
    ) {
        this.file = file;
        this.now = now;
        // Older copies of .env.example included this placeholder.
        this.encryptionKey = normalizeEncryptionKey(
            String(encryptionKey ?? "").trim() === "replace-with-32-byte-base64-key" ? "" : encryptionKey,
        );
        this.accounts = [];
        this.persisted = false;
    }

    async load() {
        const raw = await this.#readStore();
        if (raw === null) {
            this.accounts = [];
            this.persisted = false;
            return this;
        }
        this.encryptionKey ??= await this.#readKey();
        let data;
        try {
            data = JSON.parse(raw);
        } catch (e) {
            throw Error(`Invalid account store JSON: ${e.message}`);
        }
        if (!data || typeof data !== "object" || !Array.isArray(data.accounts))
            throw Error("Account store must contain an accounts array");
        const ids = new Set();
        const labels = new Set();
        const cookies = new Set();
        const out = [];
        let plaintextFound = false;
        for (let i = 0; i < data.accounts.length; i++) {
            const item = data.accounts[i];
            if (!item || typeof item !== "object")
                throw Error(`Account #${i + 1} is invalid`);
            const label = normalizeLabel(item.label);
            const key = label.toLowerCase();
            if (labels.has(key))
                throw Error(`label duplikat di account store: ${label}`);
            labels.add(key);
            let storedCookie = item.cookie;
            if (isEncryptedSecret(storedCookie)) {
                if (!this.encryptionKey)
                    throw Error(
                        "Account store is encrypted. Restore its original .muse-cookie.key file or MUSE_COOKIE_ENCRYPTION_KEY.",
                    );
                storedCookie = decryptSecret(storedCookie, this.encryptionKey);
            } else {
                plaintextFound = true;
            }
            const cookie = normalizeCookie(storedCookie, {
                requireAuth: false,
            });
            if (cookies.has(cookie))
                throw Error(`cookie duplikat di account store: ${label}`);
            cookies.add(cookie);
            let id =
                typeof item.id === "string" && item.id.trim()
                    ? item.id.trim()
                    : this.newId(ids);
            if (ids.has(id)) id = this.newId(ids);
            ids.add(id);
            const ts = new Date(this.now()).toISOString();
            const profile = normalizeProfile(item.profile);
            out.push({
                id,
                label,
                cookie,
                enabled: item.enabled !== false,
                created_at:
                    typeof item.created_at === "string" ? item.created_at : ts,
                updated_at:
                    typeof item.updated_at === "string" ? item.updated_at : ts,
                ...(profile ? { profile } : {}),
            });
        }
        this.accounts = out;
        this.persisted = true;
        if (plaintextFound && this.encryptionKey) await this.save();
        return this;
    }

    async #readStore() {
        try {
            return await readFile(this.file, "utf8");
        } catch (error) {
            if (error.code === "ENOENT") return null;
            throw error;
        }
    }

    get #keyFile() {
        return this.file + ".muse-cookie.key";
    }

    async #readKey() {
        let raw;
        try {
            raw = await readFile(this.#keyFile, "utf8");
        } catch (error) {
            if (error.code === "ENOENT") return null;
            throw error;
        }
        if (!/^[a-f0-9]{64}$/i.test(raw.trim()))
            throw Error("Invalid .muse-cookie.key file. Restore its original contents.");
        return Buffer.from(raw.trim(), "hex");
    }

    async #loadOrCreateKey() {
        const existing = await this.#readKey();
        if (existing) return existing;
        const raw = await this.#readStore();
        if (raw !== null && JSON.parse(raw).accounts?.some((account) => isEncryptedSecret(account?.cookie)))
            throw Error("Account store is encrypted. Restore its original .muse-cookie.key file or MUSE_COOKIE_ENCRYPTION_KEY.");
        const key = randomBytes(32);
        const tmp = `${this.file}.${randomBytes(8).toString("hex")}.muse-cookie.key`;
        await writeFile(tmp, key.toString("hex") + "\n", { mode: 0o600, flag: "wx" });
        try {
            // Publish a complete key and keep the winner if another process created it.
            await link(tmp, this.#keyFile);
            return key;
        } catch (error) {
            if (error.code !== "EEXIST") throw error;
            const winner = await this.#readKey();
            if (!winner) throw Error("The account key file disappeared. Retry saving the account.");
            return winner;
        } finally {
            await unlink(tmp);
        }
    }

    // Seed accounts from environment variables or cookie.txt before the first dashboard write.
    // Keep the legacy source until an account is changed.
    seedLegacy(list = []) {
        if (this.persisted) return this;
        const ids = new Set();
        const labels = new Set();
        const cookies = new Set();
        const ts = new Date(this.now()).toISOString();
        const out = [];
        list.forEach((item, i) => {
            let cookie;
            try {
                cookie = normalizeCookie(item.cookie, { requireAuth: false });
            } catch {
                return;
            }
            if (cookies.has(cookie)) return;
            cookies.add(cookie);
            let label;
            try {
                label = normalizeLabel(item.label ?? `account-${i + 1}`);
            } catch {
                label = `account-${i + 1}`;
            }
            let base = label;
            let n = 2;
            while (labels.has(label.toLowerCase())) {
                label = `${base} (${n})`;
                n += 1;
            }
            labels.add(label.toLowerCase());
            const id = this.newId(ids);
            ids.add(id);
            out.push({
                id,
                label,
                cookie,
                enabled: true,
                created_at: ts,
                updated_at: ts,
            });
        });
        this.accounts = out;
        return this;
    }

    newId(used = new Set(this.accounts.map((a) => a.id))) {
        for (;;) {
            const id = `acct_${randomBytes(5).toString("hex")}`;
            if (!used.has(id)) return id;
        }
    }

    autoLabel() {
        const labels = new Set(this.accounts.map((a) => a.label.toLowerCase()));
        for (let n = this.accounts.length + 1; ; n++) {
            const label = `account-${n}`;
            if (!labels.has(label.toLowerCase())) return label;
        }
    }

    list() {
        return this.accounts.map((a) => ({ ...a }));
    }

    get(id) {
        return this.accounts.find((a) => a.id === id) ?? null;
    }

    findByLabel(label) {
        const key = String(label ?? "").toLowerCase();
        return this.accounts.find((a) => a.label.toLowerCase() === key) ?? null;
    }

    findByLabelOrId(value) {
        return this.get(value) ?? this.findByLabel(value);
    }

    poolAccounts() {
        return this.accounts.map((a) => ({
            id: a.id,
            label: a.label,
            cookie: a.cookie,
            enabled: a.enabled,
        }));
    }

    publicAccount(account) {
        const info = cookieInfo(account.cookie);
        return {
            id: account.id,
            label: account.label,
            enabled: account.enabled,
            source: this.persisted ? "managed" : "legacy",
            created_at: account.created_at,
            updated_at: account.updated_at,
            cookie_info: {
                count: info.count,
                has_sess: info.has_sess,
                has_vml: info.has_vml,
                has_gw: info.has_gw,
            },
            profile: account.profile ?? null,
        };
    }

    #pending = Promise.resolve();

    #serialize(operation) {
        const result = this.#pending.then(operation);
        this.#pending = result.catch(() => {});
        return result;
    }

    add(input) {
        return this.#serialize(() => this.#add(input));
    }

    async #add({ label, cookie, enabled = true, profile } = {}) {
        const normalizedCookie = normalizeCookie(cookie, {
            requireAuth: true,
        });
        const normalizedProfile = normalizeProfile(profile);
        const normalizedLabel =
            label == null || String(label).trim() === ""
                ? this.autoLabel()
                : normalizeLabel(label);
        if (this.findByLabel(normalizedLabel))
            throw fail(
                409,
                `label "${normalizedLabel}" is already in use`,
                "duplicate_label",
            );
        if (this.accounts.some((a) => a.cookie === normalizedCookie))
            throw fail(
                409,
                "Cookie is already registered to another account",
                "duplicate_cookie",
            );
        const ts = new Date(this.now()).toISOString();
        const account = {
            id: this.newId(),
            label: normalizedLabel,
            cookie: normalizedCookie,
            enabled: enabled !== false,
            created_at: ts,
            updated_at: ts,
            ...(normalizedProfile ? { profile: normalizedProfile } : {}),
        };
        await this.#commit([...this.accounts, account]);
        return { ...account };
    }

    update(id, patch = {}) {
        return this.#serialize(() => this.#update(id, patch));
    }

    async #update(id, patch) {
        const idx = this.accounts.findIndex((a) => a.id === id);
        if (idx < 0) throw fail(404, "Account not found", "not_found");
        const current = this.accounts[idx];
        const next = { ...current };
        if ("label" in patch) {
            const label = normalizeLabel(patch.label);
            const conflict = this.findByLabel(label);
            if (conflict && conflict.id !== id)
                throw fail(
                    409,
                    `label "${label}" is already in use`,
                    "duplicate_label",
                );
            next.label = label;
        }
        if ("cookie" in patch) {
            const cookie = normalizeCookie(patch.cookie, {
                requireAuth: true,
            });
            if (this.accounts.some((a) => a.id !== id && a.cookie === cookie))
                throw fail(
                    409,
                    "Cookie is already registered to another account",
                    "duplicate_cookie",
                );
            next.cookie = cookie;
        }
        if ("enabled" in patch) {
            if (typeof patch.enabled !== "boolean")
                throw fail(400, "enabled must be a boolean");
            next.enabled = patch.enabled;
        }
        next.updated_at = new Date(this.now()).toISOString();
        await this.#commit(this.accounts.with(idx, next));
        return { ...next };
    }

    remove(id) {
        return this.#serialize(() => this.#remove(id));
    }

    async #remove(id) {
        const idx = this.accounts.findIndex((a) => a.id === id);
        if (idx < 0) throw fail(404, "Account not found", "not_found");
        const removed = this.accounts[idx];
        await this.#commit(this.accounts.toSpliced(idx, 1));
        return { ...removed };
    }

    save() {
        return this.#serialize(() => this.#commit(this.accounts));
    }

    async #commit(next) {
        await mkdir(dirname(this.file), { recursive: true });
        this.encryptionKey ??= await this.#loadOrCreateKey();
        const accounts = next.map((account) => ({
            ...account,
            cookie: encryptSecret(account.cookie, this.encryptionKey),
        }));
        const data = JSON.stringify(
            {
                version: STORE_VERSION,
                cookie_encryption: STORE_ENCRYPTION,
                accounts,
            },
            null,
            2,
        );
        const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        try {
            await writeFile(tmp, data, { mode: 0o600 });
            await rename(tmp, this.file);
        } catch (e) {
            try {
                await unlink(tmp);
            } catch {}
            throw e;
        }
        this.accounts = next;
        this.persisted = true;
    }
}
