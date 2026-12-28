import { randomUUID } from "node:crypto";
import { proxyFetch } from "../net/proxy.mjs";

const MUSE = "https://muse.ai";
const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_FLOWS = 20;
const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const flows = new Map();

const fail = (status, message, code = null, details = null) =>
    Object.assign(Error(message), {
        status,
        code,
        ...(details ? { details } : {}),
    });

function upstreamDetails(response) {
    const data = response?.data && typeof response.data === "object"
        ? response.data
        : {};
    return {
        upstream_status: response?.status ?? null,
        upstream_type: typeof data.type === "string" ? data.type : null,
        upstream_title: typeof data.title === "string" ? data.title : null,
        upstream_detail:
            typeof data.detail === "string"
                ? data.detail
                : typeof data.display_detail === "string"
                  ? data.display_detail
                  : typeof data.message === "string"
                    ? data.message
                    : response?.text?.slice(0, 300) || null,
    };
}

class CookieJar {
    constructor() {
        this.values = new Map();
    }
    update(setCookies = []) {
        for (const raw of setCookies) {
            if (typeof raw !== "string") continue;
            const parts = raw.split(";");
            const pair = parts[0];
            const eq = pair.indexOf("=");
            if (eq <= 0) continue;
            const name = pair.slice(0, eq).trim();
            const value = pair.slice(eq + 1).trim();
            const attrs = parts.slice(1).map((part) => part.trim().toLowerCase());
            const maxAgeAttr = attrs.find((part) => part.startsWith("max-age="));
            const maxAge = maxAgeAttr ? Number(maxAgeAttr.slice(8)) : null;
            if (!name || value === "" || (Number.isFinite(maxAge) && maxAge <= 0))
                this.values.delete(name);
            else this.values.set(name, value);
        }
    }
    get(name) {
        return this.values.get(name) ?? null;
    }
    header() {
        return [...this.values]
            .map(([name, value]) => `${name}=${value}`)
            .join("; ");
    }
}

function baseHeaders(extra = {}) {
    return {
        "User-Agent": UA,
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Content-Type": "application/json",
        Origin: MUSE,
        Referer: `${MUSE}/`,
        "sec-ch-ua":
            '"Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        ...extra,
    };
}

async function post(jar, path, body, { csrf = null, entry = null, fetchImpl = proxyFetch } = {}) {
    const headers = baseHeaders({
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
        ...(csrf ? { "x-hatch-csrf-token": csrf } : {}),
        "x-hatch-caa-reg-entry-point": entry ?? jar.entryPoint ?? "login_home",
        ...(jar.waterfallId ? { "x-hatch-waterfall-id": jar.waterfallId } : {}),
        ...(jar.header() ? { Cookie: jar.header() } : {}),
    });
    const res = await fetchImpl(`${MUSE}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
    });
    const setCookies = res.headers.getSetCookie?.() ?? [];
    jar.update(setCookies);
    const text = await res.text();
    let data = null;
    try {
        data = JSON.parse(text);
    } catch {}
    return { status: res.status, ok: res.ok, data, text: text.slice(0, 500) };
}

function pruneFlows() {
    const now = Date.now();
    for (const [id, flow] of flows) {
        if (flow.expiresAt <= now) flows.delete(id);
    }
    while (flows.size > MAX_FLOWS) flows.delete(flows.keys().next().value);
}

function csrfFromJar(jar) {
    const value = jar.get("hatch_native_auth_csrf");
    return value ? value.split(".")[0] : null;
}

export async function startOtpLogin({ email, region = "US", fetchImpl = proxyFetch } = {}) {
    const contact = typeof email === "string" ? email.trim() : "";
    if (!EMAIL_RE.test(contact) || contact.length > 254)
        throw fail(400, "Enter a valid email address", "invalid_email");
    const area = typeof region === "string" ? region.trim().toUpperCase() : "US";
    if (!/^[A-Z]{2}$/.test(area))
        throw fail(400, "region must be a 2-letter country code", "invalid_region");
    pruneFlows();
    const jar = new CookieJar();
    jar.waterfallId = randomUUID();
    jar.entryPoint = "login_home";
    const restart = await post(jar, "/api/auth/native/restart", {}, { fetchImpl });
    if (!restart.ok)
        throw fail(
            502,
            `Muse auth restart failed (HTTP ${restart.status})`,
            "otp_restart_failed",
            upstreamDetails(restart),
        );
    const csrf = csrfFromJar(jar);
    if (!csrf)
        throw fail(502, "Muse auth did not return a CSRF token", "otp_csrf_missing");
    const sent = await post(
        jar,
        "/api/auth/native/send-otp",
        { contact_point: contact, region: area },
        { csrf, entry: "login_home", fetchImpl },
    );
    if (!sent.ok)
        throw fail(
            sent.status >= 400 && sent.status < 500 ? 422 : 502,
            sent.status >= 400 && sent.status < 500
                ? `Muse rejected sending OTP (HTTP ${sent.status})`
                : `Muse send-otp failed (HTTP ${sent.status})`,
            "otp_send_failed",
            upstreamDetails(sent),
        );
    const flowId = randomUUID();
    const expiresAt = Date.now() + OTP_TTL_MS;
    flows.set(flowId, {
        email: contact,
        jar,
        csrf: csrfFromJar(jar) ?? csrf,
        expiresAt,
    });
    return { flow_id: flowId, email: contact, expires_at_ms: expiresAt };
}

function sessionCookieFromJar(jar) {
    const sess = jar.get("hatch_sess");
    if (!sess) return null;
    return jar.header();
}

export async function confirmOtpLogin({ flow_id, code, fetchImpl = proxyFetch } = {}) {
    pruneFlows();
    const flow =
        typeof flow_id === "string" ? flows.get(flow_id.trim()) : null;
    if (!flow)
        throw fail(
            404,
            "OTP login flow was not found or expired; request a new code",
            "otp_flow_not_found",
        );
    if (flow.expiresAt <= Date.now()) {
        flows.delete(flow_id);
        throw fail(410, "OTP code expired; request a new code", "otp_expired");
    }
    const otp = typeof code === "string" ? code.trim() : String(code ?? "").trim();
    if (!/^\d{6}$/.test(otp))
        throw fail(400, "Enter the 6-digit code", "invalid_otp_code");
    const confirmed = await post(
        flow.jar,
        "/api/auth/native/confirm-otp",
        {
            otp_code: otp,
            remember_device: true,
            supports_muse_link_transparency: true,
            security_key_related_origins: true,
        },
        { csrf: csrfFromJar(flow.jar) ?? flow.csrf, fetchImpl },
    );
    if (!confirmed.ok) {
        if (confirmed.status >= 400 && confirmed.status < 500) {
            const detail = upstreamDetails(confirmed).upstream_detail;
            throw fail(
                422,
                `OTP code not accepted (HTTP ${confirmed.status})${detail ? `: ${detail}` : ""}`,
                "otp_invalid",
                upstreamDetails(confirmed),
            );
        }
        throw fail(
            502,
            `Muse confirm-otp failed (HTTP ${confirmed.status})`,
            "otp_confirm_failed",
            upstreamDetails(confirmed),
        );
    }
    let sess = flow.jar.get("hatch_sess");
    let state = confirmed.data;
    if (!sess && state?.registration_state === "account_selection_required") {
        const accountId = Array.isArray(state.accounts)
            ? state.accounts[0]?.account_id
            : null;
        if (accountId == null)
            throw fail(
                502,
                "Muse requires selecting a Meta account, but returned no selectable account",
                "account_selection_required",
            );
        const selected = await post(
            flow.jar,
            "/api/auth/native/select-account",
            {
                account_id: String(accountId),
                remember_device: true,
                security_key_related_origins: true,
            },
            { csrf: csrfFromJar(flow.jar) ?? flow.csrf, fetchImpl },
        );
        if (!selected.ok) {
            const detail =
                typeof selected?.data?.detail === "string"
                    ? selected.data.detail
                    : `HTTP ${selected.status}`;
            throw fail(
                selected.status >= 400 && selected.status < 500 ? 422 : 502,
                `Muse account selection failed (HTTP ${selected.status}): ${detail}`,
                "account_selection_failed",
                upstreamDetails(selected),
            );
        }
        state = selected.data;
        sess = flow.jar.get("hatch_sess");
    }
    if (!sess) {
        flows.delete(flow_id);
        if (state?.registration_state === "completion_required")
            throw fail(422, "This email is not registered with Muse. Create the account on muse.ai first.", "otp_existing_account_required");
        throw fail(502, "Muse login did not return hatch_sess", "otp_session_missing");
    }
    const cookie = sessionCookieFromJar(flow.jar);
    flows.delete(flow_id);
    return { cookie, email: flow.email };
}
