import { join, resolve } from "node:path";
import { loadEnv } from "./env.mjs";
import { PROJECT_ROOT } from "./paths.mjs";

loadEnv();

export const DATA_DIR = resolve(PROJECT_ROOT, process.env.MUSE_DATA_DIR ?? "data");
export const COOKIE_TXT = resolve(PROJECT_ROOT, process.env.MUSE_COOKIE_FILE ?? "cookie.txt");
export const ACCOUNTS_FILE = resolve(
    PROJECT_ROOT,
    process.env.MUSE_ACCOUNTS_FILE ?? join("data", "accounts.json"),
);
export const REQUEST_LOG_FILE = resolve(
    PROJECT_ROOT,
    process.env.MUSE_REQUESTS_LOG_FILE ?? join("data", "requests.jsonl"),
);
export const PUBLIC_DIR = join(PROJECT_ROOT, "public");

export const HOST = process.env.MUSE_HOST ?? "127.0.0.1";
export const PORT = Number(process.env.MUSE_PORT ?? 18610);

export const MODELS = (process.env.MUSE_MODELS ?? "muse-chat,muse,muse-ai,gpt-4o")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
export const TIMEOUT_MS = Number(process.env.MUSE_CHAT_TIMEOUT_MS ?? 180000);
export const STRATEGY = process.env.MUSE_POOL_STRATEGY ?? "lru";
export const MAX_FAILOVER = Number(process.env.MUSE_MAX_FAILOVER ?? 2);
export const WARM_POOL = Math.max(0, Number(process.env.MUSE_WARM_POOL ?? 1) || 0);
export const KEEPALIVE_MS = Math.max(
    0,
    Number(process.env.MUSE_KEEPALIVE_MS ?? 20000) || 0,
);
const logLimit = Number(process.env.MUSE_MAX_LOG);
export const MAX_LOG = Number.isFinite(logLimit) && logLimit
    ? Math.max(1, Math.floor(logLimit))
    : 500;

export const SANDBOX_MODELS = new Set([
    "muse-sandbox",
    "muse-native",
    "muse-explore",
    "muse-sandbox-write",
    "muse-sandbox-edit",
    "muse-code",
]);
export const SANDBOX_WRITE_MODELS = new Set([
    "muse-sandbox-write",
    "muse-sandbox-edit",
    "muse-code",
]);
export const SANDBOX_MAX_FILES = Math.max(
    1,
    Number(process.env.MUSE_SANDBOX_MAX_FILES) || 2000,
);
export const SANDBOX_MAX_BYTES = Math.max(
    1024,
    Number(process.env.MUSE_SANDBOX_MAX_BYTES) || 32 * 1024 * 1024,
);
export const SANDBOX_CHAT_TIMEOUT_MS = Math.max(
    60000,
    Number(process.env.MUSE_SANDBOX_TIMEOUT_MS) || 600000,
);

export const WEB_SEARCH_SPACE = (
    process.env.MUSE_WEB_SEARCH_SPACE ??
    process.env.MUSE_WEB_SEARCH_SLUG ??
    ""
).trim();
export const WEB_SEARCH_ACTION = (
    process.env.MUSE_WEB_SEARCH_ACTION ?? "webSearch"
).trim() || "webSearch";
export const WEB_SEARCH_ACCOUNT = (process.env.MUSE_WEB_SEARCH_ACCOUNT ?? "").trim();

function parseWebSearchAccounts(raw) {
    if (typeof raw !== "string" || !raw.trim()) return {};
    try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== "object" || Array.isArray(value)) return {};
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            if (!key.trim() || !entry || typeof entry !== "object" || Array.isArray(entry))
                continue;
            const space = typeof entry.space === "string" ? entry.space.trim() : "";
            const action = typeof entry.action === "string" ? entry.action.trim() : "";
            if (space || action)
                out[key.trim()] = {
                    ...(space ? { space } : {}),
                    ...(action ? { action } : {}),
                };
        }
        return out;
    } catch {
        return {};
    }
}
export const WEB_SEARCH_ACCOUNTS = parseWebSearchAccounts(
    process.env.MUSE_WEB_SEARCH_ACCOUNTS ?? "",
);
const webSearchCacheTtl = Number(process.env.MUSE_WEB_SEARCH_CACHE_TTL_MS);
export const WEB_SEARCH_CACHE_TTL_MS =
    Number.isFinite(webSearchCacheTtl) && webSearchCacheTtl >= 0
        ? webSearchCacheTtl
        : 120000;
export const WEB_SEARCH_AUTO_PROVISION =
    !["0", "false", "off", "no"].includes(
        String(process.env.MUSE_WEB_SEARCH_AUTO_PROVISION ?? "1")
            .trim()
            .toLowerCase(),
    );
export const WEB_SEARCH_CACHE_MAX = Math.max(
    1,
    Math.min(1000, Number(process.env.MUSE_WEB_SEARCH_CACHE_MAX) || 100),
);
