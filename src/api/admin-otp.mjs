import { normalizeCookie, normalizeLabel } from "../accounts/accounts.mjs";
import {
    accountStore,
    accountView,
    pool,
    verifyCookie,
} from "../accounts/service.mjs";
import { confirmOtpLogin, startOtpLogin } from "../accounts/otp-login.mjs";
import { ensureWebSearchAccount } from "../spaces/actions.mjs";
import { redactDiagnostic } from "../diagnostics.mjs";
import { readJson, sendError, sendJson } from "./http.mjs";

function provisionInBackground(accountId) {
    ensureWebSearchAccount(accountId).catch((error) => {
        console.error(
            `[web-search] auto-provision failed for ${accountId}: ${redactDiagnostic(error?.message ?? String(error))}`,
        );
    });
}

export async function handleAdminOtp(req, res, path) {
    if (req.method !== "POST")
        return sendError(res, 405, "Method not allowed");
    if (path === "/admin/auth/otp/start") {
        const body = await readJson(req, res);
        if (!body) return;
        try {
            const result = await startOtpLogin({
                email: body.email,
                region: body.region,
            });
            return sendJson(res, 200, { object: "auth.otp", ...result });
        } catch (error) {
            return sendError(
                res,
                error.status ?? 502,
                error.message ?? "Could not start OTP login",
                error.code ?? "otp_login_error",
            );
        }
    }
    if (path === "/admin/auth/otp/verify") {
        const body = await readJson(req, res);
        if (!body) return;
        try {
            const { cookie, email } = await confirmOtpLogin({
                flow_id: body.flow_id,
                code: body.code,
            });
            const normalized = normalizeCookie(cookie, { requireAuth: true });
            const requestedLabel =
                body.label != null && String(body.label).trim()
                    ? String(body.label)
                    : email;
            const label = normalizeLabel(
                [...requestedLabel].slice(0, 80).join(""),
            );
            const verify = body.verify !== false;
            if (verify) {
                const v = await verifyCookie(normalized, label);
                if (!v.ok)
                    return sendError(
                        res,
                        422,
                        `Cookie verification failed: ${v.error}`,
                        "cookie_verification_error",
                    );
            }
            const account = await accountStore.add({
                label,
                cookie: normalized,
                enabled: body.enabled !== false,
            });
            pool.syncAccounts(accountStore.poolAccounts());
            if (verify) provisionInBackground(account.id);
            return sendJson(res, 201, {
                object: "account",
                account: accountView(account),
                verified: verify,
            });
        } catch (error) {
            return sendError(
                res,
                error.status ?? 502,
                error.message ?? "Could not verify OTP login",
                error.code ?? "otp_login_error",
            );
        }
    }
    return sendError(res, 404, "Unknown OTP login route");
}
