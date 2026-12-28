import { threadHistory } from "./threads.mjs";
import { basename } from "node:path";
import { accountStore, fetchUpstreamQuota, pool } from "../accounts/service.mjs";
import { handleAdminAccounts } from "./admin-accounts.mjs";
import { handleAdminOtp } from "./admin-otp.mjs";
import { handleAdminProxy } from "./admin-proxy.mjs";
import { handleAdminSandbox } from "./admin-sandbox.mjs";
import { handleAdminSpaces } from "./admin-spaces.mjs";
import { authorizedAdmin } from "./auth.mjs";
import { webSearchStatus } from "../spaces/actions.mjs";
import { sendJson, sendError, readJson } from "./http.mjs";
import { STARTED, logs, totals, isRequestFailure } from "./request-log.mjs";
import {
    ACCOUNTS_FILE,
    REQUEST_LOG_FILE,
    MODELS,
    STRATEGY,
    MAX_LOG,
    SANDBOX_MAX_FILES,
    SANDBOX_MAX_BYTES,
} from "../config/settings.mjs";
import { pullRemote, pushLocal } from "../sandbox/sandbox-sync.mjs";
import { classifySessions, retentionPolicyFromQuery } from "../sessions/session-retention.mjs";
import { buildSessionUsageSnapshot } from "../sessions/state.mjs";
import { proxyStatus } from "../net/proxy.mjs";
import { handleImages } from "./image-routes.mjs";
import { imageEditReference } from "./images.mjs";
import { handleVideos } from "./video-routes.mjs";
import { handleAudioSpeech } from "./audio.mjs";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function quotaActivity(rows, since, now) {
    const start = since || rows.reduce((oldest, row) => Math.min(oldest, row.ts), now);
    const duration = now - start;
    const bucketMs = duration <= DAY_MS
        ? HOUR_MS
        : Math.max(1, Math.ceil(duration / (30 * DAY_MS))) * DAY_MS;
    const count = Math.max(1, Math.ceil(duration / bucketMs));
    const counts = new Array(count).fill(0);
    for (const row of rows) {
        const index = Math.min(count - 1, Math.floor((row.ts - start) / bucketMs));
        counts[index]++;
    }
    return { start, end: now, bucket_ms: bucketMs, counts };
}

export async function handleAdmin(req, res, url) {
    const path = url.pathname;
    res.setHeader("Cache-Control", "no-store");
    if (!authorizedAdmin(req))
        return sendError(
            res,
            401,
            "Invalid admin key",
            "authentication_error",
        );
    if (path === "/admin/accounts" || path.startsWith("/admin/accounts/"))
        return await handleAdminAccounts(req, res, path);
    if (path === "/admin/proxy" || path.startsWith("/admin/proxy/"))
        return await handleAdminProxy(req, res, path);
    if (path === "/admin/auth/otp/start" || path === "/admin/auth/otp/verify")
        return await handleAdminOtp(req, res, path);
    if (path.startsWith("/admin/sandbox/"))
        return await handleAdminSandbox(req, res, url);
    if (path === "/admin/spaces/actions")
        return await handleAdminSpaces(req, res, url);
    if (req.method === "POST" && path === "/admin/spaces/playground/speech") {
        const body = await readJson(req, res);
        if (!body) return;
        return await handleAudioSpeech(req, res, { input: body.input, voice: body.voice });
    }
    if (req.method === "POST" && /^\/admin\/spaces\/playground\/(image|video|edit)$/.test(path)) {
        const body = await readJson(req, res);
        if (!body) return;
        const { prompt, size, seconds } = body;
        if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 4000)
            return sendError(res, 400, "Enter a prompt of up to 4000 characters");
        if (path.endsWith("/video"))
            return await handleVideos(req, res, { prompt, size, seconds });
        if (path.endsWith("/edit")) {
            let reference;
            try {
                reference = await imageEditReference(body.image);
            } catch (error) {
                if (!error.status) throw error;
                return sendError(res, error.status, error.message);
            }
            return await handleImages(req, res, { prompt, size, model: "muse-image-edit" }, { reference });
        }
        return await handleImages(req, res, { prompt, size });
    }

    if (req.method === "GET" && path === "/admin/status")
        return sendJson(res, 200, {
            ok: true,
            uptime_s: Math.floor((Date.now() - STARTED) / 1000),
            models: MODELS,
            strategy: STRATEGY,
            accounts: pool.status(),
            storage: {
                mode: accountStore.persisted ? "managed" : "legacy",
                file: basename(ACCOUNTS_FILE),
            },
            spaces: {
                web_search: webSearchStatus(),
            },
            outbound_proxy: await proxyStatus(),
        });
    if (req.method === "POST" && path === "/admin/reconnect") {
        pool.reconnectAll();
        pool.warm(pool.accounts.length);
        return sendJson(res, 200, { ok: true });
    }
    if (req.method === "GET" && path === "/admin/requests") {
        const rawLimit = Number(url.searchParams.get("limit") ?? 100);
        const limit = Math.min(
            MAX_LOG,
            Math.max(
                1,
                Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 100,
            ),
        );
        const status = url.searchParams.get("status");
        const model = url.searchParams.get("model");
        const account = url.searchParams.get("account");
        const tool = url.searchParams.get("tool");
        const method = url.searchParams.get("method");
        const pathQuery = url.searchParams.get("path")?.trim().toLowerCase();
        const rawSince = Number(url.searchParams.get("since"));
        const since = Number.isFinite(rawSince) ? rawSince : null;
        const filtered = logs.filter((l) => {
            if (
                status &&
                !(status === "errors"
                    ? isRequestFailure(l)
                    : status === "2xx"
                      ? l.status < 300
                      : status === "4xx"
                        ? l.status >= 400 && l.status < 500
                        : status === "5xx"
                          ? l.status >= 500
                          : l.status === Number(status))
            )
                return false;
            if (model && (l.model ?? "") !== model) return false;
            if (account && (l.account ?? "") !== account) return false;
            if (tool && (l.tool ?? "") !== tool) return false;
            if (method && String(l.method ?? "").toUpperCase() !== method.toUpperCase())
                return false;
            if (pathQuery && !String(l.path ?? "").toLowerCase().includes(pathQuery))
                return false;
            if (since != null && (Number(l.ts) || 0) < since) return false;
            return true;
        });
        return sendJson(res, 200, {
            object: "list",
            data: filtered.slice(-limit).reverse(),
            storage: {
                persisted: true,
                file: basename(REQUEST_LOG_FILE),
                total: logs.length,
                max: MAX_LOG,
            },
        });
    }
    if (req.method === "GET" && path === "/admin/stats") {
        const by = (pick) =>
            logs.reduce(
                (m, l) => {
                    const key = pick(l);
                    m[key] = (m[key] ?? 0) + 1;
                    return m;
                },
                Object.create(null),
            );
        const errs = logs.filter(isRequestFailure);
        const durations = logs
            .map((l) => Number(l.ms) || 0)
            .sort((a, b) => a - b);
        const percentile = (p) =>
            durations.length
                ? durations[
                      Math.min(
                          durations.length - 1,
                          Math.max(0, Math.ceil(durations.length * p) - 1),
                      )
                  ]
                : 0;
        const avg = durations.length
            ? Math.round(durations.reduce((n, ms) => n + ms, 0) / durations.length)
            : 0;
        const firstDurations = logs
            .map((l) => l.first_ms)
            .filter((v) => typeof v === "number");
        const avgFirst = firstDurations.length
            ? Math.round(
                  firstDurations.reduce((n, ms) => n + ms, 0) /
                      firstDurations.length,
              )
            : null;
        return sendJson(res, 200, {
            window: `last_${MAX_LOG}_requests`,
            total: logs.length,
            errors: errs.length,
            avg_ms: avg,
            p50_ms: percentile(0.5),
            p95_ms: percentile(0.95),
            p99_ms: percentile(0.99),
            avg_first_ms: avgFirst,
            completed: firstDurations.length,
            tokens: {
                prompt: logs.reduce((n, l) => n + (l.usage?.in ?? 0), 0),
                completion: logs.reduce((n, l) => n + (l.usage?.out ?? 0), 0),
                images: logs.reduce((n, l) => n + (l.usage?.images ?? 0), 0),
            },
            by_status: by((l) => String(l.status)),
            by_model: by((l) => l.model ?? "unknown"),
            by_path: by((l) => l.path),
            by_account: by((l) => l.account ?? "none"),
            by_tool: by((l) => l.tool ?? "none"),
            accounts: pool.status(),
        });
    }
    if (req.method === "GET" && path === "/admin/quota") {
        const w = url.searchParams.get("window") ?? "all";
        const now = Date.now();
        const currentDate = new Date(now);
        const thisMonth = w === "month";
        const span = {
            "1h": 3600e3,
            "24h": 86400e3,
            "7d": 7 * DAY_MS,
            "30d": 30 * DAY_MS,
        }[w];
        const since = thisMonth
            ? new Date(currentDate.getFullYear(), currentDate.getMonth(), 1).getTime()
            : span ? now - span : 0;
        const includeActivity = url.searchParams.get("activity") === "1";
        const rows = logs.filter((l) => l.ts >= since && (!(thisMonth || includeActivity) || l.ts <= now));
        const dailyRequests = thisMonth ? new Array(currentDate.getDate()).fill(0) : null;
        if (dailyRequests) {
            for (const row of rows) dailyRequests[new Date(row.ts).getDate() - 1]++;
        }
        const agg = (pick) => {
            const m = Object.create(null);
            for (const l of rows) {
                const k = pick(l);
                const e = (m[k] ??= {
                    requests: 0,
                    errors: 0,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    images: 0,
                });
                e.requests++;
                if (isRequestFailure(l)) e.errors++;
                e.prompt_tokens += l.usage?.in ?? 0;
                e.completion_tokens += l.usage?.out ?? 0;
                e.images += l.usage?.images ?? 0;
            }
            return m;
        };
        return sendJson(res, 200, {
            object: "quota.estimate",
            note: "Estimated gateway usage. For Muse account quota, see /admin/quota/upstream.",
            window: thisMonth || span ? w : "all",
            ...(dailyRequests && { daily_requests: dailyRequests }),
            ...(includeActivity && { activity: quotaActivity(rows, since, now) }),
            recent: {
                requests: rows.length,
                errors: rows.filter(isRequestFailure).length,
                prompt_tokens: rows.reduce(
                    (n, l) => n + (l.usage?.in ?? 0),
                    0,
                ),
                completion_tokens: rows.reduce(
                    (n, l) => n + (l.usage?.out ?? 0),
                    0,
                ),
                images: rows.reduce(
                    (n, l) => n + (l.usage?.images ?? 0),
                    0,
                ),
            },
            lifetime: {
                requests: totals.requests,
                errors: totals.errors,
                prompt_tokens: totals.prompt_tokens,
                completion_tokens: totals.completion_tokens,
                images: totals.images,
            },
            by_key: agg((l) => l.key ?? "anonymous"),
            by_account: agg((l) => l.account ?? "none"),
            by_model: agg((l) => l.model ?? "unknown"),
        });
    }
    if (req.method === "GET" && path === "/admin/quota/upstream") {
        const key = url.searchParams.get("account");
        const account = key
            ? accountStore.findByLabelOrId(key)
            : (accountStore.list().find((a) => a.enabled) ??
              accountStore.list()[0]);
        if (!account)
            return sendError(
                res,
                404,
                "account not found",
                "not_found",
            );
        try {
            return sendJson(
                res,
                200,
                await fetchUpstreamQuota(account),
            );
        } catch (e) {
            return sendError(
                res,
                502,
                e.message,
                "upstream_quota_error",
            );
        }
    }
    if (req.method === "GET" && path === "/admin/sessions/retention") {
        const policy = retentionPolicyFromQuery(url.searchParams);
        try {
            const sessions = await pool.sessions();
            const usage = buildSessionUsageSnapshot();
            const result = classifySessions(sessions, usage, {
                now: Date.now(),
                policy,
            });
            return sendJson(res, 200, {
                object: "session.retention",
                ...result,
            });
        } catch (e) {
            return sendError(
                res,
                e.code === "no_account" ? 503 : 502,
                e.message ?? "upstream error",
                "upstream_error",
                e.code ?? null,
            );
        }
    }
    const history = path.match(/^\/admin\/sessions\/([^/]+)\/history$/);
    if (req.method === "GET" && history)
        return await threadHistory(req, res, url, { session: history[1] });
    if (req.method === "GET" && path === "/admin/sessions") {
        try {
            const sessions = await pool.sessions();
            return sendJson(res, 200, {
                object: "list",
                data: sessions,
            });
        } catch (e) {
            return sendError(
                res,
                e.code === "no_account" ? 503 : 502,
                e.message ?? "upstream error",
                "upstream_error",
                e.code ?? null,
            );
        }
    }
    if (req.method === "GET" && path === "/admin/fs/list") {
        const remote = String(
            url.searchParams.get("path") ?? "",
        ).replace(/^\/+|\/+$/g, "");
        if (!remote || remote.split("/").some((s) => s === ".."))
            return sendError(res, 400, "invalid path");
        try {
            const result = await pool.fsList(remote);
            return sendJson(res, 200, { ok: true, result });
        } catch (e) {
            return sendError(
                res,
                e.status ?? (e.code === "no_account" ? 503 : 502),
                e.message ?? "upstream error",
                "upstream_error",
                e.code ?? null,
            );
        }
    }
    if (req.method === "POST" && path === "/admin/fs/sync") {
        const body = await readJson(req, res);
        if (!body) return;
        const direction =
            body.direction === "push"
                ? "push"
                : body.direction === "pull"
                  ? "pull"
                  : null;
        if (!direction)
            return sendError(
                res,
                400,
                "direction must be push or pull",
            );
        let label;
        const account = () => (label ??= pool.fsAccount().label);
        const fs = {
            list: (p) => pool.fsList(p, account()),
            read: (p, options) => pool.fsRead(p, account(), options),
            write: (p, b, o) => pool.fsWrite(p, b, { ...o, label: account() }),
            mkdir: (p) => pool.fsMkdir(p, account()),
        };
        try {
            const result =
                direction === "push"
                    ? await pushLocal({
                          fs,
                          localDir: body.local_dir,
                          remoteDir: body.remote_dir,
                          exclude: Array.isArray(body.exclude)
                              ? body.exclude
                              : [],
                          dryRun: body.dry_run === true,
                      })
                    : await pullRemote({
                          fs,
                          remoteDir: body.remote_dir,
                          localDir: body.local_dir,
                          exclude: Array.isArray(body.exclude)
                              ? body.exclude
                              : [],
                          dryRun: body.dry_run === true,
                          maxFiles: SANDBOX_MAX_FILES,
                          maxBytes: SANDBOX_MAX_BYTES,
                      });
            return sendJson(res, 200, { ok: true, result });
        } catch (e) {
            return sendError(
                res,
                e.status ?? (e.code === "no_account" ? 503 : 502),
                e.message ?? "sync failed",
                "upstream_error",
                e.code ?? null,
            );
        }
    }
    return sendError(
        res,
        404,
        `Unknown admin route: ${req.method} ${path}`,
    );
}
