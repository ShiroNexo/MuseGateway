import { randomUUID } from "node:crypto";
import { pool } from "../accounts/service.mjs";
import { httpError } from "../api/http.mjs";
import {
    WEB_SEARCH_ACCOUNT,
    WEB_SEARCH_ACCOUNTS,
    WEB_SEARCH_ACTION,
    WEB_SEARCH_AUTO_PROVISION,
    WEB_SEARCH_CACHE_MAX,
    WEB_SEARCH_CACHE_TTL_MS,
    WEB_SEARCH_SPACE,
} from "../config/settings.mjs";

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ACTION_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const VERTICALS = {
    web: "web_search",
    web_search: "web_search",
    search: "web_search",
    sports: "sports",
    weather: "weather",
    finance: "finance",
    finance_ticker: "finance_ticker",
};
const OPTION_KEYS = new Set([
    "since",
    "until",
    "language_code",
    "location",
    "timeout_secs",
    "hourly_hours",
    "interval",
]);
const FINANCE_INTERVALS = new Set(["1m", "30m", "1d", "1w", "1mo"]);
const searchCache = new Map();
const inflightSearch = new Map();
const provisioning = new Map();
const provisionCooldown = new Map();
const PROVISION_COOLDOWN_MS = 120000;

function validName(value, label, re) {
    if (typeof value !== "string" || !re.test(value.trim()))
        throw httpError(400, `${label} is invalid`, `invalid_${label.replace(/\W+/g, "_")}`);
    return value.trim();
}

function enabledAccounts() {
    return pool.accounts.filter((account) => account.enabled !== false);
}

function pickAccount(key) {
    if (key != null && typeof key !== "string")
        throw httpError(400, "account must be a string", "invalid_account");
    const wanted = typeof key === "string" ? key.trim() : "";
    const accounts = enabledAccounts();
    let account = null;
    if (wanted) {
        account =
            accounts.find((entry) => entry.id === wanted) ??
            accounts.find((entry) => entry.label === wanted) ??
            null;
        if (!account)
            throw httpError(404, "Space account was not found", "account_not_found");
    } else {
        account = accounts.find((entry) => entry.connected) ?? accounts[0] ?? null;
        if (!account)
            throw httpError(503, "no enabled Muse account configured", "no_account");
    }
    return account;
}

function orderedAccounts(preferred) {
    const accounts = enabledAccounts();
    if (!accounts.length) return [];
    const keys =
        typeof preferred === "string"
            ? preferred
                  .split(",")
                  .map((value) => value.trim())
                  .filter(Boolean)
            : [];
    const ordered = [];
    const seen = new Set();
    const add = (account) => {
        if (!seen.has(account)) {
            seen.add(account);
            ordered.push(account);
        }
    };
    for (const key of keys) {
        const match =
            accounts.find((entry) => entry.id === key) ??
            accounts.find((entry) => entry.label === key);
        if (match) add(match);
    }
    for (const account of accounts) if (account.connected) add(account);
    for (const account of accounts) add(account);
    return ordered;
}

function decodeBody(body) {
    if (body == null) return "";
    if (typeof body === "string") return body;
    if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
    return JSON.stringify(body);
}

function parseBody(body) {
    const text = decodeBody(body);
    if (!text.trim()) return null;
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

async function daemonRequestOn(account, { method, path, body, timeoutMs = 120000 }) {
    const result = await account.exclusive(async () => {
        const client = await account.connect();
        return client.request({
            method,
            path,
            headers: body === undefined ? {} : { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
            timeoutMs,
        });
    });
    return {
        account: account.label,
        status: result.status,
        body: parseBody(result.body),
    };
}

async function daemonRequest(accountKey, options) {
    return daemonRequestOn(pickAccount(accountKey), options);
}

function actionError(body, status) {
    const error = body?.error;
    if (typeof error === "string") return { message: error, code: null };
    if (error && typeof error === "object")
        return {
            message:
                typeof error.message === "string"
                    ? error.message
                    : typeof error.code === "string"
                      ? error.code
                      : JSON.stringify(error),
            code: typeof error.code === "string" ? error.code : null,
        };
    return {
        message: `Space action failed with HTTP ${status}`,
        code: null,
    };
}

function validateActionInput({ slug, action, args, timeoutMs }) {
    const space = validName(slug, "space slug", SLUG_RE);
    const actionName = validName(action, "action", ACTION_RE);
    if (!args || typeof args !== "object" || Array.isArray(args))
        throw httpError(400, "args must be a JSON object", "invalid_action_args");
    return {
        space,
        actionName,
        args,
        timeout: Math.max(1000, Math.min(300000, Number(timeoutMs) || 120000)),
    };
}

async function invokeSpaceActionOnAccount(account, input) {
    const result = await daemonRequestOn(account, {
        method: "POST",
        path: `/spaces/v2/${encodeURIComponent(input.space)}/actions`,
        body: { action: input.actionName, args: input.args },
        timeoutMs: input.timeout,
    });
    return { ...result, slug: input.space, action: input.actionName };
}

export function webSearchStatus() {
    return {
        configured: Boolean(WEB_SEARCH_SPACE || Object.keys(WEB_SEARCH_ACCOUNTS).length),
        space: WEB_SEARCH_SPACE || null,
        action: WEB_SEARCH_ACTION || null,
        account: WEB_SEARCH_ACCOUNT || null,
        failover: true,
        auto_provision: WEB_SEARCH_AUTO_PROVISION,
        accounts: WEB_SEARCH_ACCOUNTS,
        cache_ttl_ms: WEB_SEARCH_CACHE_TTL_MS,
        cache_max: WEB_SEARCH_CACHE_MAX,
        verticals: [...new Set(Object.values(VERTICALS))],
    };
}

export async function invokeSpaceAction({
    slug,
    action,
    args = {},
    account,
    timeoutMs = 120000,
}) {
    const input = validateActionInput({ slug, action, args, timeoutMs });
    const targetAccount = pickAccount(account);
    let result = await invokeSpaceActionOnAccount(targetAccount, input);
    const isSearchAction =
        input.actionName === WEB_SEARCH_ACTION ||
        input.actionName.toLowerCase() === "websearch";
    if (
        WEB_SEARCH_AUTO_PROVISION &&
        isSearchAction &&
        isMissingSpaceOrAction(result)
    ) {
        await provisionSearchTarget(targetAccount, {
            space: input.space,
            actionName: input.actionName,
        });
        result = await invokeSpaceActionOnAccount(targetAccount, input);
    }
    return result;
}

export async function listSpaceActions({
    slug = null,
    action = null,
    account = null,
    limit = 50,
} = {}) {
    const result = await daemonRequest(account, {
        method: "GET",
        path: "/spaces-actions",
        timeoutMs: 30000,
    });
    if (result.status < 200 || result.status >= 300)
        throw httpError(
            result.status >= 400 && result.status < 500 ? result.status : 502,
            actionError(result.body, result.status).message,
            "space_actions_unavailable",
        );
    const all = Array.isArray(result.body?.result?.invocations)
        ? result.body.result.invocations
        : [];
    const slugFilter = typeof slug === "string" && slug.trim() ? slug.trim().toLowerCase() : null;
    const actionFilter =
        typeof action === "string" && action.trim() ? action.trim().toLowerCase() : null;
    const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const invocations = all
        .filter(
            (entry) =>
                (!slugFilter || String(entry?.space_slug ?? "").toLowerCase() === slugFilter) &&
                (!actionFilter || String(entry?.action ?? "").toLowerCase() === actionFilter),
        )
        .slice(0, max);
    return { ...result, invocations };
}

function parseRawSearch(payload) {
    if (typeof payload === "string") {
        try {
            return JSON.parse(payload);
        } catch {
            return null;
        }
    }
    if (payload && typeof payload === "object" && typeof payload.rawJson === "string") {
        try {
            return JSON.parse(payload.rawJson);
        } catch {
            return null;
        }
    }
    if (payload && typeof payload === "object" && typeof payload.rawJson === "object")
        return payload.rawJson;
    return payload;
}

function mapSearchResults(raw, limit) {
    const content = raw.content && typeof raw.content === "object" ? raw.content : {};
    const summary = raw.summary && typeof raw.summary === "object" ? raw.summary : {};
    const mapped = (Array.isArray(content.results) ? content.results : [])
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
            title: item.title ?? null,
            url: item.url ?? null,
            source: item.source ?? item.domain ?? null,
            snippet: item.snippet ?? item.excerpt ?? null,
        }));
    const top = (Array.isArray(summary.top) ? summary.top : [])
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
            title: item.title ?? null,
            url: item.url ?? null,
            source: item.domain ?? null,
            snippet: item.excerpt ?? null,
            rank: item.rank ?? null,
            favicon_url: item.favicon_url ?? null,
        }));
    return (mapped.length ? mapped : top).slice(0, limit);
}

function buildSearchResult({
    query,
    vertical,
    space,
    actionName,
    account,
    max,
    includeRaw,
    raw,
}) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw httpError(502, "Web search returned an invalid response", "web_search_invalid_response");
    const content = raw.content && typeof raw.content === "object" ? raw.content : {};
    const summary = raw.summary && typeof raw.summary === "object" ? raw.summary : {};
    const engines = Array.isArray(raw.search_engines)
        ? raw.search_engines
        : Array.isArray(raw.metadata?.search_engines)
          ? raw.metadata.search_engines
          : [];
    const resultSources = Array.isArray(content.sources)
        ? content.sources
        : Array.isArray(raw.metadata?.sources)
          ? raw.metadata.sources
          : [];
    const answer =
        typeof content.summary === "string" && content.summary.trim()
            ? content.summary
            : typeof summary.content === "string" && summary.content.trim()
              ? summary.content
              : null;
    return {
        object: "web_search.result",
        query,
        vertical,
        space,
        action: actionName,
        account,
        engine: engines[0] ?? null,
        engines,
        summary: answer,
        results: mapSearchResults(raw, max),
        sources: resultSources,
        metadata: raw.metadata ?? null,
        ...(vertical !== "web_search" ? { content: raw.content ?? null } : {}),
        ...(includeRaw ? { raw } : {}),
    };
}

function normalizeVertical(value) {
    if (value === undefined || value === null || value === "") return "web_search";
    if (typeof value !== "string")
        throw httpError(400, "vertical must be a string", "invalid_vertical");
    const key = value.trim().toLowerCase();
    if (!Object.hasOwn(VERTICALS, key))
        throw httpError(
            400,
            "vertical must be web_search, sports, weather, finance, or finance_ticker",
            "invalid_vertical",
        );
    return VERTICALS[key];
}

function sanitizeStringOption(value, name, max = 200) {
    if (typeof value !== "string" || !value.trim() || value.length > max)
        throw httpError(400, `${name} must be a non-empty string up to ${max} characters`, "invalid_options");
    return value.trim();
}

function sanitizeOptions(input) {
    if (input === undefined || input === null) return undefined;
    if (typeof input !== "object" || Array.isArray(input))
        throw httpError(400, "options must be a JSON object", "invalid_options");
    for (const key of Object.keys(input))
        if (!OPTION_KEYS.has(key))
            throw httpError(400, `options.${key} is not supported`, "invalid_options");
    const out = {};
    if (input.since !== undefined)
        out.since = sanitizeStringOption(input.since, "options.since");
    if (input.until !== undefined)
        out.until = sanitizeStringOption(input.until, "options.until");
    if (input.language_code !== undefined)
        out.language_code = sanitizeStringOption(input.language_code, "options.language_code", 64);
    if (input.timeout_secs !== undefined) {
        const value = Number(input.timeout_secs);
        if (!Number.isFinite(value) || value <= 0 || value > 300)
            throw httpError(400, "options.timeout_secs must be between 1 and 300", "invalid_options");
        out.timeout_secs = value;
    }
    if (input.hourly_hours !== undefined) {
        const value = Number(input.hourly_hours);
        if (!Number.isInteger(value) || value < 1 || value > 48)
            throw httpError(400, "options.hourly_hours must be an integer from 1 to 48", "invalid_options");
        out.hourly_hours = value;
    }
    if (input.interval !== undefined) {
        if (typeof input.interval !== "string" || !FINANCE_INTERVALS.has(input.interval))
            throw httpError(400, "options.interval must be 1m, 30m, 1d, 1w, or 1mo", "invalid_options");
        out.interval = input.interval;
    }
    if (input.location !== undefined) {
        if (!input.location || typeof input.location !== "object" || Array.isArray(input.location))
            throw httpError(400, "options.location must be a JSON object", "invalid_options");
        const location = {};
        for (const key of Object.keys(input.location))
            if (!["ip", "lat", "lon", "timezone"].includes(key))
                throw httpError(400, `options.location.${key} is not supported`, "invalid_options");
        if (input.location.ip !== undefined)
            location.ip = sanitizeStringOption(input.location.ip, "options.location.ip", 100);
        if (input.location.timezone !== undefined)
            location.timezone = sanitizeStringOption(
                input.location.timezone,
                "options.location.timezone",
                100,
            );
        for (const key of ["lat", "lon"]) {
            if (input.location[key] === undefined) continue;
            const value = Number(input.location[key]);
            if (!Number.isFinite(value) || value < -180 || value > 180)
                throw httpError(400, `options.location.${key} must be a number from -180 to 180`, "invalid_options");
            location[key] = value;
        }
        if (Object.keys(location).length) out.location = location;
    }
    return Object.keys(out).length ? out : undefined;
}

function resolveSearchTarget(account, requestedSlug, requestedAction) {
    const mapped =
        WEB_SEARCH_ACCOUNTS[account.id] ??
        WEB_SEARCH_ACCOUNTS[account.label] ??
        null;
    const space = requestedSlug || mapped?.space || WEB_SEARCH_SPACE;
    const actionName = requestedAction || mapped?.action || WEB_SEARCH_ACTION;
    return { space, actionName };
}

function readCache(key) {
    if (!(WEB_SEARCH_CACHE_TTL_MS > 0)) return null;
    const entry = searchCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at >= WEB_SEARCH_CACHE_TTL_MS) {
        searchCache.delete(key);
        return null;
    }
    return entry.value;
}

function writeCache(key, value) {
    if (!(WEB_SEARCH_CACHE_TTL_MS > 0)) return;
    searchCache.delete(key);
    searchCache.set(key, { value, at: Date.now() });
    while (searchCache.size > WEB_SEARCH_CACHE_MAX) {
        const oldest = searchCache.keys().next().value;
        searchCache.delete(oldest);
    }
}

function isMissingSpaceOrAction(result) {
    const code =
        typeof result?.body?.error?.code === "string"
            ? result.body.error.code
            : typeof result?.body?.code === "string"
              ? result.body.code
              : null;
    if (result.status === 404 && code === "space_unavailable") return true;
    const message = actionError(result.body, result.status).message.toLowerCase();
    return /space_unavailable|space source directory|action ['"].*['"] is not defined|action .* not defined|action .* not found|unknown action/.test(
        message,
    );
}

function titleForSlug(slug) {
    return slug
        .split(/[-_.]+/)
        .filter(Boolean)
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join(" ") || "Muse Gateway Public";
}

function searchActionPrompt({ slug, actionName, create, finish = false }) {
    const title = titleForSlug(slug);
    const intro = create
        ? `Create a simple private fullstack web Space titled "${title}" with slug "${slug}". Keep it owner-only and do NOT create any public share link, but DO complete the normal local build and deploy so it is served at /spaces/v2/${slug}.`
        : finish
          ? `The private Space titled "${title}" with slug "${slug}" has files/build in progress but is NOT yet served at /spaces/v2/${slug}. Finish the normal local build, rebuild, and deploy now so it is active at that slug. Keep it private owner-only and do NOT create any public share link.`
          : `Update the private Space with slug "${slug}" (title normally "${title}"). Keep all existing actions unchanged and do NOT create any public share link; finish with a normal local build and deploy.`;
    return `${intro}
Add one server action named "${actionName}":
- It must be owner-only: if (!ctx.viewer?.isOwner) throw new Error("Only the Space owner can use web search.").
- Request schema: z.object({ query: z.string().trim().min(1).max(500), vertical: z.enum(["web_search", "sports", "weather", "finance", "finance_ticker"]).optional(), options: z.any().optional() }).
- Response schema: z.object({ ok: z.literal(true), rawJson: z.string() }).
- Handler: when args.vertical is "weather" call ctx.tool.weather(args.query, args.options), "sports" call ctx.tool.sports_data(args.query, args.options), "finance" call ctx.tool.finance(args.query, args.options), "finance_ticker" call ctx.tool.finance_ticker(args.query, args.options), otherwise call ctx.tool.web_search(args.query, args.options). If args.options is omitted, call the tool with only args.query. Return { ok: true, rawJson: JSON.stringify(result) }.
Do not call the LLM, agent tasks, connectors, or privileged executor. Do not add unrelated actions. Build the Space normally and reply briefly with the result and exact slug.`;
}

async function probeSearchTarget(account, target) {
    const spaceRes = await daemonRequestOn(account, {
        method: "GET",
        path: `/spaces/v2/${encodeURIComponent(target.space)}`,
        timeoutMs: 30000,
    });
    if (spaceRes.status === 404) return { space: false, action: false };
    if (spaceRes.status < 200 || spaceRes.status >= 300) {
        const error = actionError(spaceRes.body, spaceRes.status);
        throw Error(`Space check failed (HTTP ${spaceRes.status}): ${error.message}`);
    }
    const actionRes = await invokeSpaceActionOnAccount(account, {
        space: target.space,
        actionName: target.actionName,
        args: {},
        timeoutMs: 30000,
    });
    if (actionRes.status === 422) return { space: true, action: true };
    if (isMissingSpaceOrAction(actionRes)) return { space: true, action: false };
    return { space: true, action: true };
}

async function waitForProvisionedTarget(account, target, attempts = 20) {
    let state = { space: false, action: false };
    for (let i = 0; i < attempts; i++) {
        state = await probeSearchTarget(account, target);
        if (state.space && state.action) return state;
        await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return state;
}

async function provisionSearchTarget(account, target) {
    const key = `${account.id ?? account.label}:${target.space}:${target.actionName}`;
    const running = provisioning.get(key);
    if (running) return running;
    const cooldownUntil = provisionCooldown.get(key) ?? 0;
    if (Date.now() < cooldownUntil)
        throw Error(
            `auto-provisioning for ${target.space}/${target.actionName} is cooling down`,
        );
    const task = (async () => {
        const sessionId = randomUUID();
        let state = await probeSearchTarget(account, target);
        if (state.space && state.action)
            return {
                account: account.label,
                space: target.space,
                action: target.actionName,
                already: true,
            };
        if (!state.space) {
            console.log(
                `[web-search] auto-provisioning ${target.space}/${target.actionName} on ${account.label}`,
            );
            await account.runChat({
                prompt: searchActionPrompt({
                    slug: target.space,
                    actionName: target.actionName,
                    create: true,
                }),
                session_id: sessionId,
                timeoutMs: 300000,
            });
            state = await waitForProvisionedTarget(account, target);
            if (!state.space) {
                console.log(
                    `[web-search] finishing Space build ${target.space} on ${account.label}`,
                );
                await account.runChat({
                    prompt: searchActionPrompt({
                        slug: target.space,
                        actionName: target.actionName,
                        create: false,
                        finish: true,
                    }),
                    session_id: sessionId,
                    timeoutMs: 300000,
                });
                state = await waitForProvisionedTarget(account, target);
            }
        }
        if (state.space && !state.action) {
            console.log(
                `[web-search] adding action ${target.actionName} to ${target.space} on ${account.label}`,
            );
            await account.runChat({
                prompt: searchActionPrompt({
                    slug: target.space,
                    actionName: target.actionName,
                    create: false,
                }),
                session_id: sessionId,
                timeoutMs: 300000,
            });
            state = await waitForProvisionedTarget(account, target);
        }
        if (!state.space || !state.action)
            throw Error(
                `auto-provisioning did not create ${target.space}/${target.actionName}`,
            );
        return {
            account: account.label,
            space: target.space,
            action: target.actionName,
            already: false,
        };
    })();
    provisioning.set(key, task);
    try {
        const result = await task;
        provisionCooldown.delete(key);
        return result;
    } catch (error) {
        provisionCooldown.set(key, Date.now() + PROVISION_COOLDOWN_MS);
        throw error;
    } finally {
        if (provisioning.get(key) === task) provisioning.delete(key);
    }
}

export async function ensureWebSearchAccount(accountKey) {
    if (!WEB_SEARCH_AUTO_PROVISION) return null;
    const account =
        typeof accountKey === "string"
            ? pool.accounts.find(
                  (entry) =>
                      entry.id === accountKey || entry.label === accountKey,
              )
            : accountKey;
    if (!account || account.enabled === false) return null;
    const target = {
        account,
        ...resolveSearchTarget(account, null, null),
    };
    if (!target.space || !target.actionName || !target.space.trim())
        return null;
    return provisionSearchTarget(account, target);
}

async function executeWebSearch({
    text,
    vertical,
    options,
    requestedSlug,
    requestedAction,
    requestedAccount,
    max,
    includeRaw,
    allowProvision,
}) {
    const candidates = orderedAccounts(requestedAccount ?? WEB_SEARCH_ACCOUNT);
    if (!candidates.length)
        throw httpError(503, "no enabled Muse account configured", "no_account");
    const targets = candidates.map((account) => ({
        account,
        ...resolveSearchTarget(account, requestedSlug, requestedAction),
    }));
    if (!targets.some((target) => target.space))
        throw httpError(
            503,
            "Web search is not configured: set MUSE_WEB_SEARCH_SPACE, MUSE_WEB_SEARCH_ACCOUNTS, or pass a Space slug",
            "web_search_not_configured",
        );
    const failures = [];
    for (const target of targets) {
        if (!target.space) {
            failures.push(`${target.account.label}: no Space configured for this account`);
            continue;
        }
        if (!target.actionName) {
            failures.push(`${target.account.label}: no action configured for this account`);
            continue;
        }
        try {
            const args = { query: text };
            if (vertical !== "web_search") args.vertical = vertical;
            if (options) args.options = options;
            const input = validateActionInput({
                slug: target.space,
                action: target.actionName,
                args,
                timeoutMs: 120000,
            });
            let result = await invokeSpaceActionOnAccount(target.account, input);
            if (
                allowProvision && WEB_SEARCH_AUTO_PROVISION &&
                isMissingSpaceOrAction(result)
            ) {
                try {
                    await provisionSearchTarget(target.account, target);
                    result = await invokeSpaceActionOnAccount(target.account, input);
                } catch (error) {
                    failures.push(
                        `${target.account.label}: auto-provision failed: ${error.message ?? String(error)}`,
                    );
                    continue;
                }
            }
            if (result.status < 200 || result.status >= 300) {
                const error = actionError(result.body, result.status);
                failures.push(`${result.account}: ${error.message}`);
                continue;
            }
            if (
                result.body &&
                typeof result.body === "object" &&
                result.body.ok === false
            ) {
                const error = actionError(result.body, 502);
                failures.push(`${result.account}: ${error.message}`);
                continue;
            }
            const payload =
                result.body && typeof result.body === "object" && "data" in result.body
                    ? result.body.data
                    : result.body;
            const raw = parseRawSearch(payload);
            try {
                return buildSearchResult({
                    query: text,
                    vertical,
                    space: target.space,
                    actionName: target.actionName,
                    account: result.account,
                    max,
                    includeRaw,
                    raw,
                });
            } catch (error) {
                failures.push(`${result.account}: ${error.message}`);
            }
        } catch (error) {
            failures.push(`${target.account.label}: ${error.message ?? String(error)}`);
        }
    }
    const detail = failures.slice(0, 5).join("; ");
    throw httpError(
        502,
        `Web search failed on ${targets.length} account(s)${detail ? `: ${detail}` : ""}`,
        "web_search_failed",
    );
}

export async function webSearch({
    query,
    slug,
    action,
    account,
    vertical,
    options,
    limit = 20,
    includeRaw = false,
    allowProvision = true,
} = {}) {
    if (typeof query !== "string" || !query.trim() || query.length > 500)
        throw httpError(400, "query must be a non-empty string up to 500 characters", "invalid_query");
    const text = query.trim();
    const tool = normalizeVertical(vertical);
    const cleanOptions = sanitizeOptions(options);
    const requestedSlug = slug ? validName(slug, "space slug", SLUG_RE) : null;
    const requestedAction = action ? validName(action, "action", ACTION_RE) : null;
    const max = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));

    const requestedAccount =
        typeof account === "string" && account.trim() ? account.trim() : null;
    if (requestedAccount) {
        const exists = enabledAccounts().some(
            (entry) => entry.id === requestedAccount || entry.label === requestedAccount,
        );
        if (!exists)
            throw httpError(404, "Space account was not found", "account_not_found");
    }

    const cacheKey = JSON.stringify({
        query: text,
        vertical: tool,
        options: cleanOptions ?? null,
        slug: requestedSlug,
        action: requestedAction,
        account: requestedAccount,
        accountRevision: pool.accountRevision,
        defaultSpace: WEB_SEARCH_SPACE || null,
        defaultAction: WEB_SEARCH_ACTION || null,
        accountMap: WEB_SEARCH_ACCOUNTS,
        limit: max,
        includeRaw: Boolean(includeRaw),
        allowProvision,
    });
    const cached = readCache(cacheKey);
    if (cached) return { ...cached, cached: true, deduped: false };
    if (WEB_SEARCH_CACHE_TTL_MS > 0 && inflightSearch.has(cacheKey)) {
        const shared = await inflightSearch.get(cacheKey);
        return { ...shared, cached: false, deduped: true };
    }
    const run = executeWebSearch({
        text,
        vertical: tool,
        options: cleanOptions,
        requestedSlug,
        requestedAction,
        requestedAccount,
        max,
        includeRaw,
        allowProvision,
    });
    if (!(WEB_SEARCH_CACHE_TTL_MS > 0)) {
        const result = await run;
        return { ...result, cached: false, deduped: false };
    }
    const pending = run.then((result) => {
        writeCache(cacheKey, result);
        return result;
    });
    inflightSearch.set(cacheKey, pending);
    try {
        const result = await pending;
        return { ...result, cached: false, deduped: false };
    } finally {
        if (inflightSearch.get(cacheKey) === pending) inflightSearch.delete(cacheKey);
    }
}

export { actionError };
