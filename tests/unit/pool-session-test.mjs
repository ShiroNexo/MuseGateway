// Unit test: pinned cached-session account must not bypass disabled/cooldown state.
import assert from "node:assert/strict";
import { Account, Pool } from "../../src/accounts/pool.mjs";

function fakeAccount(label, opts = {}) {
    return {
        id: label,
        label,
        enabled: opts.enabled !== false,
        cooldownUntil: opts.cooldownUntil ?? 0,
        connecting: null,
        lastUsed: 0,
        requests: 0,
        failures: 0,
        lastError: null,
        closed: 0,
        close() {
            this.closed += 1;
        },
        async runChat() {
            this.requests += 1;
            return { text: "ok", account: this.label };
        },
    };
}

const lane = new Account({ label: "fixture" });
const payload = Buffer.alloc(1024);
assert.equal(await lane.exclusive(() => payload), payload);
assert.equal(await lane.tail, undefined);
await assert.rejects(lane.exclusive(() => { throw Error("failed"); }), /failed/);
assert.equal(await lane.exclusive(() => "next"), "next");
const stub = { fsPut: async () => {} };
for (let i = 0; i < 520; i++) await lane.ensureToolHelper(stub, "helper-" + i);
assert.equal(lane.toolHelpers.size, 512);

const managed = new Pool({ accounts: [], keepaliveMs: 0 });
const item = { id: "fixture", label: "test", cookie: "fixture-1" };
managed.syncAccounts([item]);
const original = managed.accounts[0];
assert.equal(original.keepaliveMs, 0);
const revision = managed.accountRevision;
managed.syncAccounts([item]);
assert.equal(managed.accountRevision, revision);
let closes = 0;
original.client = { send: {}, close() { closes++; } };
managed.syncAccounts([{ ...item, enabled: false }]);
assert.equal(closes, 1);
assert.equal(original.connected, false);
await assert.rejects(original.connect(), { code: "account_disabled" });
managed.syncAccounts([item]);
assert.equal(original.enabled, true);
managed.syncAccounts([{ ...item, cookie: "fixture-2" }]);
assert.notEqual(managed.accounts[0], original);
assert.ok(managed.accountRevision > revision);
await assert.rejects(original.connect(), { code: "account_disabled" });

const now = Date.now();
const pool = new Pool({ accounts: [], maxFailover: 2 });
const cooling = fakeAccount("cooling", { cooldownUntil: now + 60_000 });
const disabled = fakeAccount("disabled", { enabled: false });
const good = fakeAccount("good");
pool.accounts = [cooling, disabled, good];
assert.throws(() => pool.fsAccount("disabled"), { code: "no_account" });
assert.throws(() => pool.fsAccount("missing"), { code: "no_account" });
assert.equal(pool.fsAccount("good"), good);

assert.equal(pool.sessionAccountUsable("cooling"), null);
assert.equal(pool.sessionAccountUsable("disabled"), null);
assert.equal(pool.sessionAccountUsable("good"), good);

const r = await pool.chat({ prompt: "hi", accountLabel: "cooling" });
assert.equal(r.account, "good");
assert.equal(good.requests, 1);
assert.equal(cooling.requests, 0);

const pool2 = new Pool({ accounts: [], maxFailover: 2 });
const a = fakeAccount("A");
const b = fakeAccount("B");
pool2.accounts = [a, b];
const pinned = await pool2.chat({ prompt: "hi", accountLabel: "A" });
assert.equal(pinned.account, "A");
assert.equal(a.requests, 1);
assert.equal(b.requests, 0);

await assert.rejects(pool2.chat({ prompt: "pinned", requiredAccountId: "missing" }), { code: "no_account" });
const required = await pool2.chat({ prompt: "pinned", requiredAccountId: "B" });
assert.equal(required.account, "B");
assert.equal(a.requests, 1);

const accepted = fakeAccount("accepted");
const standby = fakeAccount("standby");
accepted.runChat = async () => { throw Object.assign(Error("stream ended"), { turnAccepted: true }); };
const pool3 = new Pool({ accounts: [], maxFailover: 2 });
pool3.accounts = [accepted, standby];
await assert.rejects(pool3.chat({ prompt: "test" }), /stream ended/);
assert.equal(standby.requests, 0);

const slow = fakeAccount("slow");
slow.runChat = async () => { throw Object.assign(Error("deadline"), { code: "chat_timeout" }); };
pool3.accounts = [slow, standby];
await assert.rejects(pool3.chat({ prompt: "test" }), { code: "chat_timeout" });
assert.equal(standby.requests, 0);
assert.equal(slow.failures, 0);

console.log("pool session pin and failover tests: ok");
