import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { confirmOtpLogin, startOtpLogin } from "../../src/accounts/otp-login.mjs";

const calls = [];
const email = `otp-${randomUUID()}@example.com`;
const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, headers: options.headers, body });
    const json = (status, headers = {}) => {
        const h = new Headers({ "content-type": "application/json" });
        for (const c of headers["set-cookie"] ?? []) h.append("set-cookie", c);
        return new Response(JSON.stringify({ ok: status < 400 }), {
            status,
            headers: h,
        });
    };
    if (url.endsWith("/api/auth/native/restart")) {
        return json(201, {
            "set-cookie": [
                "hatch_native_auth_csrf=csrf123.sig; Max-Age=600; Path=/; HttpOnly",
                "hatch_native_auth_temp=temp123; Max-Age=600; Path=/; HttpOnly",
                "hatch_native_auth_state=state123; Max-Age=600; Path=/; HttpOnly",
                "hatch_native_auth_device=device123; Max-Age=2592000; Path=/; HttpOnly",
            ],
        });
    }
    if (url.endsWith("/api/auth/native/send-otp")) {
        assert.equal(options.headers["x-hatch-csrf-token"], "csrf123");
        assert.equal(options.headers["x-hatch-caa-reg-entry-point"], "login_home");
        assert.match(options.headers.Cookie, /hatch_native_auth_csrf=csrf123\.sig/);
        assert.deepEqual(body, { contact_point: email, region: "US" });
        return json(201, {
            "set-cookie": ["hatch_native_auth_state=state456; Path=/; HttpOnly"],
        });
    }
    if (url.endsWith("/api/auth/native/confirm-otp")) {
        assert.equal(body.otp_code, "123456");
        assert.equal(body.remember_device, true);
        assert.match(options.headers.Cookie, /hatch_native_auth_state=state456/);
        return json(200, {
            "set-cookie": [
                "hatch_native_auth_csrf=; Max-Age=0; Path=/",
                "hatch_sess=sess123.v1%3Aabc; Max-Age=2592000; Path=/; HttpOnly",
                "__Host-hatch_one_tap=oneTap123; Max-Age=7776000; Path=/; HttpOnly",
            ],
        });
    }
    throw Error(`unexpected request ${url}`);
};

await assert.rejects(
    () => startOtpLogin({ email: "not-an-email", fetchImpl }),
    /valid email/,
);
const started = await startOtpLogin({ email, fetchImpl });
assert.equal(started.email, email);
assert.equal(calls.length, 2);
await assert.rejects(
    () => confirmOtpLogin({ flow_id: started.flow_id, code: "12", fetchImpl }),
    /6-digit/,
);
const confirmed = await confirmOtpLogin({
    flow_id: started.flow_id,
    code: "123456",
    fetchImpl,
});
assert.equal(confirmed.email, email);
assert.match(confirmed.cookie, /hatch_sess=sess123\.v1%3Aabc/);
assert.match(confirmed.cookie, /__Host-hatch_one_tap=oneTap123/);
assert.doesNotMatch(confirmed.cookie, /hatch_native_auth_csrf/);
assert.equal(calls.length, 3);
await assert.rejects(
    () =>
        confirmOtpLogin({
            flow_id: started.flow_id,
            code: "123456",
            fetchImpl,
        }),
    /expired|not found/i,
);
const unregistered = await startOtpLogin({ email, fetchImpl });
let checks = 0;
await assert.rejects(
    () => confirmOtpLogin({
        flow_id: unregistered.flow_id,
        code: "123456",
        fetchImpl: async (url) => {
            assert.ok(url.endsWith("/api/auth/native/confirm-otp"));
            checks++;
            return Response.json({ registration_state: "completion_required" });
        },
    }),
    { code: "otp_existing_account_required" },
);
assert.equal(checks, 1);
console.log("OTP login API checks passed.");
