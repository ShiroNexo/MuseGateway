import { redactDiagnostic } from "../diagnostics.mjs";
import { basename } from "node:path";
import { normalizeCookie, normalizeLabel } from "../accounts/accounts.mjs";
import {
    fetchUpstreamQuota,
    accountStore,
    pool,
    precheckAccountInput,
    accountView,
    listAccountViews,
    verifyCookie,
    reconnectPoolAccount,
} from "../accounts/service.mjs";
import { ACCOUNTS_FILE } from "../config/settings.mjs";
import { ensureWebSearchAccount } from "../spaces/actions.mjs";
import { sendJson, sendError, readJson, httpError } from "./http.mjs";

export async function handleAdminAccounts(req, res, path) {
    if (req.method === "GET" && path === "/admin/accounts")
        return sendJson(res, 200, {
            object: "list",
            data: listAccountViews(),
            storage: {
                mode: accountStore.persisted ? "managed" : "legacy",
                file: basename(ACCOUNTS_FILE),
            },
        });
    if (req.method === "POST" && path === "/admin/accounts") {
        const body = await readJson(req, res);
        if (!body) return;
        try {
            const { cookie, label } = precheckAccountInput(body);
            let verified = false;
            if (body.verify !== false) {
                const v = await verifyCookie(cookie, label ?? "verify");
                if (!v.ok)
                    return sendError(
                        res,
                        422,
                        `Cookie verification failed: ${v.error}`,
                        "cookie_verification_error",
                    );
                verified = true;
            }
            const account = await accountStore.add({
                label: label ?? undefined,
                cookie,
                enabled: body.enabled !== false,
            });
            pool.syncAccounts(accountStore.poolAccounts());
            if (verified)
                ensureWebSearchAccount(account.id).catch((error) => {
                    console.error(
                        `[web-search] auto-provision failed for ${account.id}: ${error?.message ?? String(error)}`,
                    );
                });
            return sendJson(res, 201, {
                object: "account",
                account: accountView(account),
                verified,
            });
        } catch (e) {
            return sendError(
                res,
                e.status ?? 400,
                e.message ?? "Could not add account",
                e.code ?? "invalid_request_error",
            );
        }
    }
    if (req.method === "POST" && path === "/admin/accounts/bulk") {
        const body = await readJson(req, res);
        if (!body) return;
        if (
            !Array.isArray(body.items) ||
            !body.items.length ||
            body.items.length > 50
        )
            return sendError(
                res,
                400,
                "items must be an array of 1 to 50 accounts",
            );
        const verify = body.verify === true;
        const added = [];
        const errors = [];
        for (let i = 0; i < body.items.length; i++) {
            const item = body.items[i];
            try {
                if (
                    !item ||
                    typeof item !== "object" ||
                    Array.isArray(item)
                )
                    throw httpError(400, "Each item must be an object");
                const { cookie, label } = precheckAccountInput(item);
                if (verify) {
                    const v = await verifyCookie(
                        cookie,
                        label ?? `bulk-${i + 1}`,
                    );
                    if (!v.ok)
                        throw httpError(
                            422,
                            `Verification failed: ${v.error}`,
                            "cookie_verification_error",
                        );
                }
                const account = await accountStore.add({
                    label: label ?? undefined,
                    cookie,
                    enabled: item.enabled !== false,
                });
                added.push(account);
            } catch (e) {
                errors.push({
                    index: i,
                    label:
                        typeof item?.label === "string"
                            ? item.label
                            : null,
                    error: redactDiagnostic(e.message ?? String(e)),
                });
            }
        }
        if (added.length)
            pool.syncAccounts(accountStore.poolAccounts());
        return sendJson(res, 200, {
            object: "account.bulk",
            added: added.map(accountView),
            errors,
        });
    }
    const accountMatch = path.match(
        /^\/admin\/accounts\/([^/]+)(?:\/(test|reconnect|quota|diagnose))?$/,
    );
    if (accountMatch) {
        let accountId;
        try {
            accountId = decodeURIComponent(accountMatch[1]);
        } catch {
            return sendError(res, 400, "Invalid account ID");
        }
        const action = accountMatch[2] ?? null;
        const account = accountStore.get(accountId);
        if (!account)
            return sendError(
                res,
                404,
                "Account not found",
                "not_found",
            );
        if (req.method === "GET" && !action)
            return sendJson(res, 200, {
                object: "account",
                account: accountView(account),
            });
        if (req.method === "GET" && action === "quota") {
            try {
                return sendJson(
                    res,
                    200,
                    await fetchUpstreamQuota({
                        id: account.id,
                        label: account.label,
                        cookie: account.cookie,
                    }),
                );
            } catch (e) {
                return sendError(
                    res,
                    502,
                    e.message ?? "Could not fetch quota",
                    "upstream_quota_error",
                );
            }
        }
        if (req.method === "GET" && action === "diagnose") {
            const acct =
                pool.accounts.find((entry) => entry.id === account.id) ??
                pool.accounts.find((entry) => entry.label === account.label) ??
                null;
            const status =
                pool.status().find((entry) => entry.id === account.id) ??
                pool.status().find((entry) => entry.label === account.label) ??
                null;
            const creds = acct?.creds ?? null;
            const recommendations = [];
            if (!acct)
                recommendations.push(
                    "Account is missing from the connection pool; save or reconnect the account.",
                );
            else if (!acct.enabled)
                recommendations.push("Enable this account before using or reconnecting it.");
            if (acct && !acct.connected)
                recommendations.push("Account is not connected; run Test or Reconnect.");
            if (acct?.cooldownUntil > Date.now())
                recommendations.push(
                    `Account is cooling down for ${Math.max(0, acct.cooldownUntil - Date.now())} ms.`,
                );
            if (acct?.lastError)
                recommendations.push(
                    `Last error (${acct.lastErrorStage ?? "unknown"}): ${acct.lastError}. Run Test or Reconnect to re-check connectivity.`,
                );
            if (!recommendations.length) recommendations.push("Connection looks healthy.");
            return sendJson(res, 200, {
                object: "account.diagnosis",
                account_id: account.id,
                account: accountView(account),
                status,
                upstream: creds
                    ? {
                          vm_id: creds.vmId ?? null,
                          vm_state: creds.vmState ?? null,
                          gateway_identity: creds.gatewayIdentity ?? null,
                          config_scope: creds.configScope ?? null,
                          gates: creds.gateValues ?? null,
                          fetched_at_ms: creds.fetchedAt ?? null,
                          token_age_ms: creds.fetchedAt
                              ? Math.max(0, Date.now() - creds.fetchedAt)
                              : null,
                          has_notary_token: Boolean(creds.notaryToken),
                      }
                    : null,
                wake: acct
                    ? {
                          last_at_ms: acct.lastWakeAt || null,
                          status: acct.lastWakeStatus,
                          error: acct.lastWakeError,
                      }
                    : null,
                recommendations,
            });
        }
        if (req.method === "POST" && action === "diagnose") {
            if (!account.enabled)
                return sendError(
                    res,
                    409,
                    "Enable this account before diagnosing it",
                    "account_disabled",
                );
            pool.syncAccounts(accountStore.poolAccounts());
            const acct =
                pool.accounts.find((entry) => entry.id === account.id) ??
                pool.accounts.find((entry) => entry.label === account.label);
            if (!acct)
                return sendError(
                    res,
                    503,
                    "Account is missing from the pool",
                    "no_account",
                );
            const started = Date.now();
            let probe;
            try {
                await acct.connect();
                probe = { ok: true, latency_ms: Date.now() - started };
            } catch (error) {
                probe = {
                    ok: false,
                    latency_ms: Date.now() - started,
                    error: redactDiagnostic(error.message ?? String(error)),
                    code: error.code ?? null,
                    stage: error.stage ?? "connect",
                };
            }
            const status =
                pool.status().find((entry) => entry.id === account.id) ??
                pool.status().find((entry) => entry.label === account.label) ??
                null;
            return sendJson(res, 200, {
                object: "account.diagnosis",
                account_id: account.id,
                account: accountView(account),
                probe,
                status,
                wake: {
                    last_at_ms: acct.lastWakeAt || null,
                    status: acct.lastWakeStatus,
                    error: acct.lastWakeError,
                },
                recommendations: probe.ok
                    ? ["Connection probe succeeded."]
                    : [
                          `Connection probe failed during ${probe.stage}: ${probe.error}. Check the cookie, try Reconnect, or verify the Muse VM is awake.`,
                      ],
            });
        }
        if (req.method === "POST" && action === "test") {
            const v = await verifyCookie(account.cookie, account.label);
            if (!v.ok)
                return sendError(
                    res,
                    422,
                    `Cookie verification failed: ${v.error}`,
                    "cookie_verification_error",
                );
            return sendJson(res, 200, {
                ok: true,
                account_id: account.id,
                latency_ms: v.latency_ms,
            });
        }
        if (req.method === "POST" && action === "reconnect") {
            if (!account.enabled)
                return sendError(
                    res,
                    409,
                    "Enable this account before reconnecting",
                    "account_disabled",
                );
            pool.syncAccounts(accountStore.poolAccounts());
            const acct =
                pool.accounts.find((a) => a.id === account.id) ??
                pool.accounts.find((a) => a.label === account.label);
            if (!acct)
                return sendError(
                    res,
                    503,
                    "Account is missing from the pool",
                    "no_account",
                );
            const v = await reconnectPoolAccount(acct);
            if (!v.ok)
                return sendError(
                    res,
                    502,
                    `Reconnect failed: ${v.error}`,
                    "upstream_error",
                );
            return sendJson(res, 200, {
                ok: true,
                account_id: account.id,
                latency_ms: v.latency_ms,
                status: accountView(account).status,
            });
        }
        if (
            (req.method === "PATCH" || req.method === "PUT") &&
            !action
        ) {
            const body = await readJson(req, res);
            if (!body) return;
            try {
                const allowed = new Set([
                    "label",
                    "cookie",
                    "enabled",
                    "verify",
                ]);
                for (const key of Object.keys(body))
                    if (!allowed.has(key))
                        throw httpError(
                            400,
                            `Unknown field: ${key}`,
                        );
                if (
                    !("label" in body) &&
                    !("cookie" in body) &&
                    !("enabled" in body)
                )
                    throw httpError(
                        400,
                        "No fields to update",
                    );
                const patch = {};
                if ("label" in body) {
                    const label = normalizeLabel(body.label);
                    const conflict = accountStore.findByLabel(label);
                    if (conflict && conflict.id !== account.id)
                        throw httpError(
                            409,
                            `label "${label}" is already in use`,
                            "duplicate_label",
                        );
                    patch.label = label;
                }
                if ("enabled" in body) {
                    if (typeof body.enabled !== "boolean")
                        throw httpError(400, "enabled must be a boolean");
                    patch.enabled = body.enabled;
                }
                let verified = false;
                if ("cookie" in body) {
                    const cookie = normalizeCookie(body.cookie, {
                        requireAuth: true,
                    });
                    if (
                        accountStore
                            .list()
                            .some(
                                (a) =>
                                    a.id !== account.id &&
                                    a.cookie === cookie,
                            )
                    )
                        throw httpError(
                            409,
                            "Cookie is already registered to another account",
                            "duplicate_cookie",
                        );
                    if (body.verify !== false) {
                        const v = await verifyCookie(
                            cookie,
                            patch.label ?? account.label,
                        );
                        if (!v.ok)
                            return sendError(
                                res,
                                422,
                                `Cookie verification failed: ${v.error}`,
                                "cookie_verification_error",
                            );
                        verified = true;
                    }
                    patch.cookie = cookie;
                }
                const updated = await accountStore.update(
                    account.id,
                    patch,
                );
                pool.syncAccounts(accountStore.poolAccounts());
                return sendJson(res, 200, {
                    object: "account",
                    account: accountView(updated),
                    verified,
                });
            } catch (e) {
                return sendError(
                    res,
                    e.status ?? 400,
                    e.message ?? "Could not update account",
                    e.code ?? "invalid_request_error",
                );
            }
        }
        if (req.method === "DELETE" && !action) {
            try {
                await accountStore.remove(account.id);
                pool.syncAccounts(accountStore.poolAccounts());
                return sendJson(res, 200, {
                    ok: true,
                    id: account.id,
                    label: account.label,
                });
            } catch (e) {
                return sendError(
                    res,
                    e.status ?? 500,
                    e.message ?? "Could not delete account",
                    e.code ?? "storage_error",
                );
            }
        }
        return sendError(
            res,
            405,
            `Method not allowed for account route: ${req.method}`,
        );
    }
    return sendError(
        res,
        404,
        `Unknown admin route: ${req.method} ${path}`,
    );
}
