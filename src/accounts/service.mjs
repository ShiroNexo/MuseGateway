import { redactDiagnostic } from "../diagnostics.mjs";
import {
    COOKIE_TXT,
    ACCOUNTS_FILE,
    TIMEOUT_MS,
    STRATEGY,
    MAX_FAILOVER,
    KEEPALIVE_MS,
} from "../config/settings.mjs";
import { AccountStore, normalizeCookie, normalizeLabel } from "./accounts.mjs";
import { loadLegacyAccounts } from "./legacy-accounts.mjs";
import { Pool, Account } from "./pool.mjs";
import { httpError } from "../api/http.mjs";
import { proxyFetch } from "../net/proxy.mjs";

const QUOTA_ACTION_ID =
    process.env.MUSE_QUOTA_ACTION_ID ??
    "40c985ea28ddf1a46e03882544f090568fddef8571";
const QUOTA_DEPLOYMENT_ID =
    process.env.MUSE_QUOTA_DEPLOYMENT_ID ?? "dpl_4US8Vafhq8Xs323NjguQSZye3Eom";
const QUOTA_BODY = '["$@1","$undefined",null]';

async function quotaRequest(account, body) {
    if (!account?.cookie) throw Error("no account cookie");
    const r = await proxyFetch("https://muse.ai/", {
        method: "POST",
        headers: {
            accept: "text/x-component",
            "accept-language": "en-US,en;q=0.9",
            "content-type": "text/plain;charset=UTF-8",
            dnt: "1",
            origin: "https://muse.ai",
            priority: "u=1, i",
            referer: "https://muse.ai/",
            "next-action": QUOTA_ACTION_ID,
            "next-router-state-tree":
                "%5B%22%22%2C%7B%22children%22%3A%5B%22(authenticated)%22%2C%7B%22children%22%3A%5B%22(shell)%22%2C%7B%22children%22%3A%5B%5B%22path%22%2C%22%22%2C%22oc%22%2Cnull%5D%2C%7B%22children%22%3A%5B%22__PAGE__%22%2C%7B%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C0%5D%7D%2Cnull%2Cnull%2C16%5D",
            "sec-ch-prefers-color-scheme": "dark",
            "sec-ch-ua":
                '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": '"Windows"',
            "sec-fetch-dest": "empty",
            "sec-fetch-mode": "cors",
            "sec-fetch-site": "same-origin",
            "user-agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
            "x-deployment-id": QUOTA_DEPLOYMENT_ID,
            cookie: account.cookie,
        },
        body,
        signal: AbortSignal.timeout(15000),
    });
    return { r, text: await r.text() };
}
export async function fetchUpstreamQuota(account) {
    const { r, text } = await quotaRequest(account, QUOTA_BODY);
    if (!r.ok)
        throw Object.assign(
            Error(`upstream quota HTTP ${r.status}: ${text.slice(0, 200)}`),
            { status: r.status },
        );
    let subscription = null;
    for (const line of text.split(/\r?\n/)) {
        const i = line.indexOf(":");
        if (i < 0) continue;
        try {
            const v = JSON.parse(line.slice(i + 1));
            if (v?.success && v.subscription) {
                subscription = v.subscription;
                break;
            }
        } catch {}
    }
    if (!subscription)
        throw Object.assign(Error("subscription not found in response"), {
            code: "parse_failed",
        });
    const tier = subscription.tier ?? {};
    const usage = subscription.usage ?? {};
    return {
        object: "quota.upstream",
        account_id: account.id ?? null,
        account: account.label,
        fetched_at: new Date().toISOString(),
        plan: {
            subscriptionType: subscription.subscriptionType,
            tierId: tier.tierId,
            name: tier.name,
            tierCode: tier.tierCode,
            isPaid: tier.isPaid,
            rank: tier.rank,
        },
        status: subscription.statusSubtitle ?? null,
        usage: {
            state: usage.state,
            percentUsed: usage.percentUsed,
            quotaStatus: usage.quotaStatus,
            resetsAt: usage.resetsAt,
            resetsAtIso: usage.resetsAt
                ? new Date(usage.resetsAt * 1000).toISOString()
                : null,
            rowLabel: subscription.usageRowLabel ?? null,
            rowValueLabel: subscription.usageRowValueLabel ?? null,
        },
        topup: {
            balance: subscription.topupBalance,
            total: subscription.topupTotal,
            eligible: subscription.topupEligible,
            rowLabel: subscription.topupRowLabel ?? null,
            rowValueLabel: subscription.topupRowValueLabel ?? null,
        },
        source: "muse.ai server action",
    };
}

export const accountStore = new AccountStore(ACCOUNTS_FILE, {
    encryptionKey: process.env.MUSE_COOKIE_ENCRYPTION_KEY,
});
await accountStore.load();
if (!accountStore.persisted)
    accountStore.seedLegacy(
        await loadLegacyAccounts({ cookieFile: COOKIE_TXT }),
    );

export const pool = new Pool({
    accounts: accountStore.poolAccounts(),
    strategy: STRATEGY,
    maxFailover: MAX_FAILOVER,
    timeoutMs: TIMEOUT_MS,
    keepaliveMs: KEEPALIVE_MS,
});

export function precheckAccountInput(input, excludeId = null) {
    const cookie = normalizeCookie(input?.cookie, { requireAuth: true });
    let label = null;
    if (input?.label != null && input.label !== "") {
        if (typeof input.label !== "string")
            throw httpError(400, "Label must be a string");
        if (input.label.trim()) label = normalizeLabel(input.label);
    }
    if (label) {
        const conflict = accountStore.findByLabel(label);
        if (conflict && conflict.id !== excludeId)
            throw httpError(
                409,
                `label "${label}" is already in use`,
                "duplicate_label",
            );
    }
    if (
        accountStore
            .list()
            .some((a) => a.id !== excludeId && a.cookie === cookie)
    )
        throw httpError(
            409,
            "Cookie is already registered to another account",
            "duplicate_cookie",
        );
    return { cookie, label };
}
export function accountView(account) {
    const base = accountStore.publicAccount(account);
    const statuses = pool.status();
    const status =
        statuses.find((s) => s.id === account.id) ??
        statuses.find((s) => s.label === account.label) ??
        null;
    return { ...base, status };
}
export function listAccountViews() {
    const snapshot = pool.status();
    const statuses = new Map(snapshot.map((s) => [s.id ?? s.label, s]));
    const byLabel = new Map(snapshot.map((s) => [s.label, s]));
    return accountStore.list().map((account) => {
        const base = accountStore.publicAccount(account);
        const status =
            statuses.get(account.id) ?? byLabel.get(account.label) ?? null;
        return { ...base, status };
    });
}
function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(
            () => reject(Object.assign(Error(message), { code: "timeout" })),
            ms,
        );
        timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
export async function verifyCookie(cookie, label = "verify") {
    const started = Date.now();
    const acct = new Account({ label, cookie });
    try {
        await withTimeout(
            acct.connect(),
            20000,
            "Connection to Muse timed out after 20 seconds",
        );
        return { ok: true, latency_ms: Date.now() - started };
    } catch (e) {
        return {
            ok: false,
            error: redactDiagnostic(e.message ?? String(e)),
            code: e.code ?? null,
            stage: e.stage ?? "connect",
            latency_ms: Date.now() - started,
        };
    } finally {
        acct.close();
    }
}
export async function reconnectPoolAccount(acct) {
    const started = Date.now();
    acct.cooldownUntil = 0;
    acct.failures = 0;
    acct.lastError = null;
    acct.lastErrorStage = null;
    acct.lastErrorCode = null;
    acct.lastErrorAt = 0;
    acct.close();
    try {
        await withTimeout(
            acct.connect(),
            20000,
            "Connection to Muse timed out after 20 seconds",
        );
        return { ok: true, latency_ms: Date.now() - started };
    } catch (e) {
        acct.close();
        acct.lastError = redactDiagnostic(e.message ?? String(e));
        acct.lastErrorStage = e.stage ?? "connect";
        acct.lastErrorCode = e.code ?? null;
        acct.lastErrorAt = Date.now();
        return {
            ok: false,
            error: acct.lastError,
            code: e.code ?? null,
            stage: acct.lastErrorStage,
            latency_ms: Date.now() - started,
        };
    }
}
