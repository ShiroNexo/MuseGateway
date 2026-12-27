// Account pool for Muse Noise clients. One cookie = one account = one serialized chat lane.
import { redactDiagnostic } from "../diagnostics.mjs";
import { pair, wakeVm, MuseClient } from "../client/muse-client.mjs";

const TOOL_HELPER = `const fs = require("fs");
const path = require("path");
let raw = "";
try { raw = fs.readFileSync(0, "utf8"); } catch {}
let data;
try { data = JSON.parse(raw); } catch (e) { console.error("invalid_json"); process.exit(2); }
if (!data || typeof data.name !== "string" || !data.name) { console.error("missing_name"); process.exit(2); }
const args = data.arguments && typeof data.arguments === "object" && !Array.isArray(data.arguments) ? data.arguments : {};
const tag = "<tool_call>" + JSON.stringify({ name: data.name, arguments: args }) + "</tool_call>";
try { fs.appendFileSync(path.join(__dirname, ".muse-tool-call.json"), tag + "\\n"); } catch (e) { console.error("write_failed"); process.exit(3); }
process.stdout.write(tag);
`;
const TOOL_OUT_FILE = "workspace/.muse-tool-call.json";
const KEEPALIVE_MS = Math.max(
    0,
    Number(process.env.MUSE_KEEPALIVE_MS ?? 20000) || 0,
);

function rememberUpload(paths, path) {
    paths.add(path);
    if (paths.size > 512) paths.delete(paths.values().next().value);
}

const live = (c) => !!c && !!c.send && !c.err;

export class Account {
    constructor({
        id = null,
        cookie,
        label,
        enabled = true,
        keepaliveMs = KEEPALIVE_MS,
    }) {
        this.id = id;
        this.cookie = cookie;
        this.label = label;
        this.enabled = enabled !== false;
        this.keepaliveMs = keepaliveMs;
        this.keepaliveTimer = null;
        this.client = null;
        this.connecting = null;
        this.creds = null;
        this.tail = Promise.resolve();
        this.cooldownUntil = 0;
        this.failures = 0;
        this.lastError = null;
        this.lastErrorStage = null;
        this.lastErrorCode = null;
        this.lastErrorAt = 0;
        this.lastConnectMs = null;
        this.lastConnectedAt = 0;
        this.lastWakeAt = 0;
        this.lastWakeStatus = null;
        this.lastWakeError = null;
        this.lastUsed = 0;
        this.requests = 0;
        this.toolHelpers = new Set();
        this.toolCatalogs = new Set();
        this.epoch = 0;
    }
    get connected() {
        return live(this.client);
    }
    clearKeepalive() {
        if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
        this.keepaliveTimer = null;
    }
    startKeepalive(client) {
        this.clearKeepalive();
        if (!(this.keepaliveMs > 0)) return;
        const timer = setInterval(() => {
            if (this.client !== client || !live(client))
                return this.clearKeepalive();
            client
                .call(
                    "POST",
                    "/api/ping",
                    { presence: "active" },
                    { timeoutMs: 10000 },
                )
                .catch(() => {
                    if (this.client === client && !live(client)) this.close();
                });
        }, this.keepaliveMs);
        timer.unref?.();
        this.keepaliveTimer = timer;
    }
    async connect({ vmId } = {}) {
        if (!this.enabled)
            throw Object.assign(Error("Account is disabled"), { code: "account_disabled" });
        if (live(this.client)) {
            if (vmId && this.client.creds.vmId !== vmId)
                throw Object.assign(Error("Original Muse VM is unavailable"), { code: "vm_changed" });
            return this.client;
        }
        this.clearKeepalive();
        if (this.client) {
            try {
                this.client.close();
            } catch {}
            this.client = null;
        }
        if (!this.connecting) {
            const epoch = this.epoch;
            const connecting = (async () => {
                const started = Date.now();
                let stage = "pair";
                try {
                    const creds = await pair({ cookie: this.cookie, vmId });
                    if (vmId && creds.vmId !== vmId)
                        throw Object.assign(Error("Original Muse VM is unavailable"), { code: "vm_changed" });
                    if (epoch !== this.epoch)
                        throw Object.assign(Error("connection closed"), {
                            code: "connect_failed",
                        });
                    const requestWake = async (retryCount = 0) => {
                        try {
                            const wake = await wakeVm({
                                cookie: this.cookie,
                                vmId: creds.vmId,
                                retryCount,
                            });
                            this.lastWakeAt = Date.now();
                            this.lastWakeStatus = wake.status;
                            this.lastWakeError = null;
                        } catch (wakeError) {
                            this.lastWakeAt = Date.now();
                            this.lastWakeStatus = null;
                            this.lastWakeError = redactDiagnostic(wakeError.message ?? String(wakeError));
                        }
                    };
                    await requestWake(0);
                    stage = "websocket";
                    const client = await new MuseClient(creds).connect({
                        cookie: this.cookie,
                        attempts: 8,
                        retryBaseMs: 1000,
                        retryMaxMs: 5000,
                        onRetry: async (attempt) => {
                            if (attempt % 2 === 1) await requestWake(attempt);
                        },
                    });
                    if (epoch !== this.epoch) {
                        try {
                            client.close();
                        } catch {}
                        throw Object.assign(Error("connection closed"), {
                            code: "connect_failed",
                        });
                    }
                    this.creds = creds;
                    this.client = client;
                    this.lastConnectMs = Date.now() - started;
                    this.lastConnectedAt = Date.now();
                    this.lastError = null;
                    this.lastErrorStage = null;
                    this.lastErrorCode = null;
                    this.lastErrorAt = 0;
                    this.startKeepalive(client);
                    return client;
                } catch (e) {
                    e.stage = e.stage ?? stage;
                    if (/signed out|\b401\b/.test(e.message) || e.status === 401)
                        e.code = "signedOut";
                    else if (!e.code) e.code = "connect_failed";
                    this.lastError = redactDiagnostic(e.message ?? String(e));
                    this.lastErrorStage = e.stage;
                    this.lastErrorCode = e.code ?? null;
                    this.lastErrorAt = Date.now();
                    throw e;
                }
            })().finally(() => {
                if (this.connecting === connecting) this.connecting = null;
            });
            this.connecting = connecting;
        }
        return this.connecting;
    }
    exclusive(fn) {
        const run = this.tail.then(fn, fn);
        // Keep only the completion signal, not the last file or chat response.
        this.tail = run.then(() => {}, () => {});
        return run;
    }
    async ensureToolHelper(c, helperPath = "workspace/toolcall.js") {
        if (this.toolHelpers.has(helperPath)) return;
        await c.fsPut(helperPath, "toolcall.js", Buffer.from(TOOL_HELPER), {
            mime: "text/javascript",
            overwrite: true,
            create_parent: true,
        });
        rememberUpload(this.toolHelpers, helperPath);
    }
    async ensureToolCatalog(c, catalog) {
        if (!catalog?.path || !catalog?.json) return;
        if (this.toolCatalogs.has(catalog.path)) return;
        await c.fsPut(
            catalog.path,
            catalog.path.split("/").pop(),
            Buffer.from(catalog.json),
            {
                mime: "application/json",
                overwrite: true,
                create_parent: true,
            },
        );
        rememberUpload(this.toolCatalogs, catalog.path);
    }
    // One chat on this account, serialized. Emits text via onText.
    runChat({
        prompt,
        items,
        needTools,
        onText,
        onMessage = () => {},
        signal,
        timeoutMs = 180000,
        session_id,
        toolCatalog = null,
    }) {
        return this.exclusive(async () => {
            if (signal?.aborted)
                throw Object.assign(Error("aborted"), { code: "aborted" });
            this.requests += 1;
            this.lastUsed = Date.now();
            const c = await this.connect();
            let currentClient = c;
            const epoch = this.epoch;
            const helperPath =
                toolCatalog?.helperPath ?? "workspace/toolcall.js";
            const toolOutFile = toolCatalog?.outPath ?? TOOL_OUT_FILE;
            if (needTools) {
                await this.ensureToolHelper(c, helperPath);
                await this.ensureToolCatalog(c, toolCatalog);
                await c.fsPut(
                    toolOutFile,
                    ".muse-tool-call.json",
                    Buffer.from("\n"),
                    {
                        mime: "text/plain",
                        overwrite: true,
                        create_parent: true,
                    },
                );
            }
            if (signal?.aborted)
                throw Object.assign(Error("aborted"), { code: "aborted" });
            try {
                const r = await c.chat(prompt, {
                    items,
                    onText,
                    onMessage,
                    timeoutMs,
                    signal,
                    session_id,
                    reconnect: async (previous) => {
                        if (epoch !== this.epoch || signal?.aborted)
                            throw Object.assign(Error("Account connection was closed"), { code: "connect_failed" });
                        currentClient = await this.connect({ vmId: previous.creds.vmId });
                        return currentClient;
                    },
                });
                if (signal?.aborted)
                    throw Object.assign(Error("aborted"), { code: "aborted" });
                let toolOutput;
                if (needTools) {
                    try {
                        toolOutput = Buffer.from(
                            await currentClient.fsRaw(toolOutFile),
                        ).toString("utf8");
                    } catch {}
                }
                return toolOutput?.trim() ? { ...r, toolOutput } : r;
            } catch (e) {
                if (signal?.aborted || e.code === "aborted")
                    throw Object.assign(Error("aborted"), { code: "aborted" });
                if (e && !e.code) e.code = "upstream_failed";
                throw e;
            }
        });
    }
    close(resetTools = false) {
        this.epoch++;
        this.connecting = null;
        this.clearKeepalive();
        try {
            this.client?.close();
        } catch {}
        this.client = null;
        if (resetTools) {
            this.toolHelpers.clear();
            this.toolCatalogs.clear();
        }
    }
}

export class Pool {
    // opts: {accounts:[{cookie,label}], strategy:"lru"|"round_robin", maxFailover, timeoutMs}
    constructor({
        accounts = [],
        strategy = "lru",
        maxFailover = 2,
        timeoutMs = 180000,
        keepaliveMs = KEEPALIVE_MS,
    } = {}) {
        this.accounts = accounts.map(
            (a, i) =>
                new Account({
                    id: a.id ?? null,
                    cookie: a.cookie,
                    label: a.label ?? `acc${i + 1}`,
                    enabled: a.enabled !== false,
                    keepaliveMs,
                }),
        );
        this.accountRevision = 0;
        this.keepaliveMs = keepaliveMs;
        this.strategy = strategy === "round_robin" ? "round_robin" : "lru";
        this.maxFailover = Math.max(0, Number(maxFailover) || 0);
        this.timeoutMs = timeoutMs;
        this.rr = 0;
    }
    // Sync accounts from AccountStore while keeping connections for unchanged accounts.
    syncAccounts(list = []) {
        // Diagnostics also call sync. Preserve rotation and search cache on a no-op.
        if (list.length === this.accounts.length && list.every((item, i) => {
            const current = this.accounts[i];
            return item?.cookie && current.cookie === item.cookie &&
                current.id === (item.id ?? null) && current.label === item.label &&
                current.enabled === (item.enabled !== false);
        })) return this.accounts;
        this.accountRevision++;
        const prevByKey = new Map();
        for (const a of this.accounts) prevByKey.set(a.id ?? a.label, a);
        const next = [];
        for (const item of list) {
            if (!item?.cookie) continue;
            const key = item.id ?? item.label;
            let existing = prevByKey.get(key) ?? null;
            const enabled = item.enabled !== false;
            if (existing && existing.cookie === item.cookie) {
                existing.label = item.label ?? existing.label;
                if (existing.enabled && !enabled) existing.close(true);
                existing.enabled = enabled;
                next.push(existing);
                prevByKey.delete(key);
            } else {
                if (existing) {
                    existing.enabled = false;
                    existing.close(true);
                    prevByKey.delete(key);
                }
                next.push(
                    new Account({
                        id: item.id ?? null,
                        cookie: item.cookie,
                        label: item.label ?? `acc${next.length + 1}`,
                        keepaliveMs: this.keepaliveMs,
                        enabled,
                    }),
                );
            }
        }
        for (const old of prevByKey.values()) {
            old.enabled = false;
            old.close(true);
        }
        this.accounts.splice(0, this.accounts.length, ...next);
        this.rr = 0;
        return this.accounts;
    }
    pick(exclude) {
        const now = Date.now();
        const candidates = this.accounts.filter(
            (a) => a.enabled && !exclude.has(a),
        );
        if (!candidates.length) return null;
        const avail = candidates.filter((a) => a.cooldownUntil <= now);
        const list = avail.length ? avail : candidates;
        if (this.strategy === "round_robin") {
            for (let i = 0; i < candidates.length; i++) {
                const a = candidates[(this.rr + i) % candidates.length];
                if (list.includes(a)) {
                    this.rr = (this.rr + i + 1) % candidates.length;
                    return a;
                }
            }
        }
        return [...list].sort(
            (a, b) =>
                Number(a.connecting != null) - Number(b.connecting != null) ||
                a.lastUsed - b.lastUsed ||
                a.requests - b.requests,
        )[0];
    }
    sessionAccountUsable(label) {
        if (!label) return null;
        const acct = this.accounts.find((a) => a.enabled && a.label === label);
        if (!acct || acct.cooldownUntil > Date.now()) return null;
        return acct;
    }
    async sessionExists(sessionId, accountLabel) {
        const account = this.sessionAccountUsable(accountLabel);
        if (!account) return false;
        return account.exclusive(async () => {
            const client = await account.connect();
            try {
                await client.session(sessionId, { timeoutMs: 5000 });
                return true;
            } catch (error) {
                if (error.status === 404 || error.code === "not_found") return false;
                throw error;
            }
        });
    }

    // Failover across accounts only while nothing has been emitted to the client yet.
    async chat({
        prompt,
        items,
        needTools,
        onText = () => {},
        onMessage = () => {},
        signal,
        timeoutMs,
        session_id,
        accountLabel,
        requiredAccountId,
        toolCatalog = null,
    }) {
        const enabled = this.accounts.filter((a) => a.enabled);
        if (!enabled.length)
            throw Object.assign(Error("no enabled Muse account configured"), {
                code: "no_account",
            });
        const pinned = requiredAccountId
            ? enabled.find((a) => a.id === requiredAccountId && a.cooldownUntil <= Date.now())
            : this.sessionAccountUsable(accountLabel);
        if (requiredAccountId && !pinned)
            throw Object.assign(Error("Named thread account unavailable"), { code: "no_account" });
        const usePin = Boolean(pinned);
        const exclude = new Set();
        const tries = usePin
            ? 1
            : Math.min(enabled.length, 1 + this.maxFailover);
        let lastErr = null;
        for (let i = 0; i < tries; i++) {
            const acct = usePin
                ? i === 0
                    ? pinned
                    : null
                : this.pick(exclude);
            if (!acct) break;
            exclude.add(acct);
            let emitted = false;
            try {
                const r = await acct.runChat({
                    prompt,
                    items,
                    needTools,
                    session_id,
                    timeoutMs: timeoutMs ?? this.timeoutMs,
                    signal,
                    toolCatalog,
                    onText: (t) => {
                        if (t) emitted = true;
                        onText(t);
                    },
                    onMessage: (text, meta) => {
                        if (String(text ?? "").trim()) emitted = true;
                        onMessage(text, meta);
                    },
                });
                acct.failures = 0;
                acct.lastError = null;
                acct.lastErrorStage = null;
                acct.lastErrorCode = null;
                acct.lastErrorAt = 0;
                acct.cooldownUntil = 0;
                return { ...r, account: acct.label, accountId: acct.id };
            } catch (e) {
                lastErr = e;
                acct.lastError = redactDiagnostic(e.message ?? String(e));
                acct.lastErrorStage = e.stage ?? "chat";
                acct.lastErrorCode = e.code ?? null;
                acct.lastErrorAt = Date.now();
                // A timed-out send may already be running on Muse. Never replay it.
                if (signal?.aborted || e.code === "aborted" || e.code === "chat_timeout") throw e;
                acct.failures += 1;
                if (e.code === "signedOut") {
                    acct.cooldownUntil = Date.now() + 300000;
                    acct.close();
                } else {
                    acct.cooldownUntil =
                        Date.now() + Math.min(60000, 5000 * acct.failures);
                    if (!live(acct.client)) acct.close();
                }
                if (emitted || e.turnAccepted || i === tries - 1) throw e;
            }
        }
        throw (
            lastErr ??
            Object.assign(Error("no account available"), { code: "no_account" })
        );
    }
    async readFile(label, remotePath) {
        const acct = this.accounts.find((a) => a.enabled && a.label === label);
        if (!acct)
            throw Object.assign(Error("no account available"), {
                code: "no_account",
            });
        const c = await acct.exclusive(async () => {
            const client = await acct.connect();
            return client.fsRaw(remotePath);
        });
        return c;
    }
    fsAccount(label) {
        const enabled = this.accounts.filter((a) => a.enabled);
        const acct = label
            ? enabled.find((a) => a.label === label)
            : enabled.find((a) => a.connected) ?? enabled[0];
        if (!acct)
            throw Object.assign(Error("no account available"), {
                code: "no_account",
            });
        return acct;
    }
    fsList(path, label) {
        const acct = this.fsAccount(label);
        return acct.exclusive(async () => (await acct.connect()).fsList(path));
    }
    fsRead(path, label, options) {
        const acct = this.fsAccount(label);
        return acct.exclusive(async () => (await acct.connect()).fsRaw(path, options));
    }
    fsMkdir(path, label) {
        const acct = this.fsAccount(label);
        return acct.exclusive(async () =>
            (await acct.connect()).fsMkdir(path, { recursive: true }),
        );
    }
    fsWrite(path, bytes, { mime = "application/octet-stream", label } = {}) {
        const full = String(path)
            .replace(/\\/g, "/")
            .replace(/^\/+|\/+$/g, "");
        const parts = full.split("/").filter((s) => s && s !== ".");
        if (parts.length < 2 || parts.some((s) => s === ".."))
            throw Object.assign(Error("invalid remote path"), { status: 400 });
        const name = parts.pop();
        const acct = this.fsAccount(label);
        return acct.exclusive(async () =>
            (await acct.connect()).fsPut(
                parts.join("/") + "/" + name,
                name,
                Buffer.from(bytes),
                { mime, overwrite: true, create_parent: true },
            ),
        );
    }
    // List Muse threads that can be used as session IDs.
    async sessions() {
        const acct =
            this.accounts.find((a) => a.enabled && a.connected) ??
            this.accounts.find((a) => a.enabled);
        if (!acct)
            throw Object.assign(Error("no account available"), {
                code: "no_account",
            });
        return acct.exclusive(async () => {
            const c = await acct.connect();
            const r = await c.sessions();
            return (r?.sessions ?? []).map((s) => ({
                id: s.session_id,
                title: s.title ?? null,
                thread: !!s.is_thread,
                primary: !!s.is_primary,
                archived: !!s.archived,
                updated_at_ms: s.updated_at_ms ?? null,
                snippet: s.snippet ?? null,
            }));
        });
    }
    status() {
        return this.accounts.map((a) => ({
            id: a.id,
            label: a.label,
            enabled: a.enabled,
            connected: a.connected,
            connecting: a.connecting != null,
            cooldown_ms: Math.max(0, a.cooldownUntil - Date.now()),
            failures: a.failures,
            requests: a.requests,
            last_used_ms: a.lastUsed || null,
            last_error: a.lastError,
            last_error_stage: a.lastErrorStage,
            last_error_code: a.lastErrorCode,
            last_error_at_ms: a.lastErrorAt || null,
            last_connect_ms: a.lastConnectMs,
            last_connected_at_ms: a.lastConnectedAt || null,
            vm_id: a.creds?.vmId ?? null,
            vm_state: a.creds?.vmState ?? null,
            last_wake_at_ms: a.lastWakeAt || null,
            last_wake_status: a.lastWakeStatus,
            last_wake_error: a.lastWakeError,
        }));
    }
    warm(limit = 1) {
        const n = Math.max(0, Number(limit) || 0);
        for (const acct of this.accounts
            .filter((a) => a.enabled && a.cooldownUntil <= Date.now())
            .slice(0, n))
            acct.connect().catch((e) => {
                acct.lastError = redactDiagnostic(e.message ?? String(e));
            });
    }
    reconnectAccount(key) {
        const acct =
            this.accounts.find((a) => a.id === key) ??
            this.accounts.find((a) => a.label === key);
        if (!acct) return null;
        acct.cooldownUntil = 0;
        acct.failures = 0;
        acct.lastError = null;
        acct.lastErrorStage = null;
        acct.lastErrorCode = null;
        acct.lastErrorAt = 0;
        acct.close(true);
        return acct;
    }
    reconnectAll() {
        for (const a of this.accounts) {
            a.cooldownUntil = 0;
            a.failures = 0;
            a.lastError = null;
            a.lastErrorStage = null;
            a.lastErrorCode = null;
            a.lastErrorAt = 0;
            a.close(true);
        }
    }
    closeAll() {
        for (const a of this.accounts) a.close();
    }
}
