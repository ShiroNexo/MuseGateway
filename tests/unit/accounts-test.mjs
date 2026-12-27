import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    AccountStore,
    cookieInfo,
    normalizeCookie,
    normalizeLabel,
} from "../../src/accounts/accounts.mjs";

const COOKIE_A =
    "Cookie: hatch_sess=alpha; hatch_vml=beta; hatch_gw=gamma; other=1";
const COOKIE_B = "hatch_sess=bravo; hatch_vml=charlie; hatch_gw=delta; other=2";
const ENCRYPTION_KEY = randomBytes(32).toString("base64");

const dir = await mkdtemp(join(tmpdir(), "muse-accounts-test-"));
try {
    assert.equal(
        normalizeCookie(COOKIE_A, { requireAuth: true }),
        "hatch_sess=alpha; hatch_vml=beta; hatch_gw=gamma; other=1",
    );
    assert.equal(
        normalizeCookie("hatch_sess=alpha", { requireAuth: true }),
        "hatch_sess=alpha",
    );
    assert.throws(
        () => normalizeCookie("hatch_vml=alpha", { requireAuth: true }),
        /hatch_sess/,
    );
    assert.throws(() => normalizeCookie("x=1\nhatch_sess=a"), /newline/);
    assert.throws(() => normalizeCookie("no-equals"), /name=value/);
    assert.equal(normalizeLabel("  primary   account "), "primary account");
    assert.throws(() => normalizeLabel("x".repeat(81)), /maksimal/);
    assert.deepEqual(cookieInfo(COOKIE_A), {
        count: 4,
        has_sess: true,
        has_vml: true,
        has_gw: true,
    });

    let tick = Date.parse("2026-12-25T00:00:00Z");
    const store = new AccountStore(join(dir, "accounts.json"), {
        now: () => tick++,
        encryptionKey: ENCRYPTION_KEY,
    });
    await store.load();
    assert.equal(store.persisted, false);
    store.seedLegacy([
        { label: "Utama", cookie: COOKIE_A },
        { label: " utama ", cookie: COOKIE_B },
    ]);
    assert.equal(store.list().length, 2);
    assert.match(store.list()[1].label, /^utama \(2\)$/i);
    assert.equal(store.persisted, false);

    const firstId = store.list()[0].id;
    const added = await store.add({
        label: "Cadangan",
        cookie: "hatch_sess=one; hatch_vml=two",
    });
    assert.match(added.id, /^acct_[0-9a-f]{10}$/);
    assert.equal(store.persisted, true);
    const saved = JSON.parse(
        await readFile(join(dir, "accounts.json"), "utf8"),
    );
    assert.equal(saved.version, 2);
    assert.equal(saved.cookie_encryption, "aes-256-gcm");
    assert.equal(saved.accounts.length, 3);
    assert.notEqual(saved.accounts[2].cookie, added.cookie);
    assert.match(saved.accounts[2].cookie, /^enc:v1:/);
    assert.equal(JSON.stringify(saved).includes("hatch_sess=one"), false);

    const pub = store.publicAccount(added);
    assert.equal(pub.cookie_info.has_sess, true);
    assert.equal("cookie" in pub, false);
    assert.equal(JSON.stringify(pub).includes("hatch_sess=one"), false);

    await assert.rejects(
        store.add({ label: "cadangan", cookie: COOKIE_B }),
        /is already in use/,
    );
    await assert.rejects(
        store.add({ label: "Dup", cookie: COOKIE_A }),
        /already registered/,
    );
    await assert.rejects(
        store.add({ label: "Bad", cookie: "hatch_vml=x" }),
        /hatch_sess/,
    );

    const auto = await store.add({ cookie: "hatch_sess=z; hatch_vml=y" });
    assert.match(auto.label, /^account-\d+$/);
    const renamed = await store.update(firstId, {
        label: "Nama Baru",
        enabled: false,
    });
    assert.equal(renamed.label, "Nama Baru");
    assert.equal(renamed.enabled, false);
    await assert.rejects(
        store.update(firstId, { label: "Cadangan" }),
        /is already in use/,
    );
    await store.update(firstId, {
        cookie: "hatch_sess=new; hatch_vml=newvml",
        enabled: true,
    });
    const reloaded = new AccountStore(join(dir, "accounts.json"), {
        encryptionKey: ENCRYPTION_KEY,
    });
    await reloaded.load();
    assert.equal(reloaded.persisted, true);
    const persisted = reloaded.get(firstId);
    assert.equal(persisted.cookie, "hatch_sess=new; hatch_vml=newvml");
    assert.equal(persisted.enabled, true);

    await reloaded.remove(firstId);
    await assert.rejects(reloaded.remove(firstId), /not found/);

    const legacyFile = join(dir, "legacy-accounts.json");
    await writeFile(
        legacyFile,
        JSON.stringify({
            version: 1,
            accounts: [
                {
                    id: "acct_legacy",
                    label: "Legacy",
                    cookie: "hatch_sess=legacy; hatch_vml=value",
                    enabled: true,
                },
            ],
        }),
    );
    const migrated = new AccountStore(legacyFile, {
        encryptionKey: ENCRYPTION_KEY,
    });
    await migrated.load();
    assert.equal(
        migrated.get("acct_legacy").cookie,
        "hatch_sess=legacy; hatch_vml=value",
    );
    const migratedRaw = await readFile(legacyFile, "utf8");
    assert.equal(migratedRaw.includes("hatch_sess=legacy"), false);
    assert.match(JSON.parse(migratedRaw).accounts[0].cookie, /^enc:v1:/);
    const withoutKey = new AccountStore(legacyFile, { encryptionKey: "" });
    await assert.rejects(withoutKey.load(), /MUSE_COOKIE_ENCRYPTION_KEY/);

    const plainFile = join(dir, "plain-accounts.json");
    await writeFile(
        plainFile,
        JSON.stringify({
            version: 1,
            accounts: [
                {
                    id: "acct_plain",
                    label: "Plain",
                    cookie: "hatch_sess=plain; hatch_vml=value",
                },
            ],
        }),
    );
    const noKeyStore = new AccountStore(plainFile, { encryptionKey: "" });
    await noKeyStore.load();
    const keyFile = plainFile + ".muse-cookie.key";
    await assert.rejects(readFile(keyFile), { code: "ENOENT" });
    await mkdir(keyFile);

    const failed = await Promise.allSettled([
        noKeyStore.update("acct_plain", { label: "Uncommitted" }),
        noKeyStore.update("acct_plain", { enabled: false }),
    ]);
    assert.ok(failed.every((result) => result.status === "rejected"));
    assert.equal(noKeyStore.get("acct_plain").label, "Plain");
    assert.equal(noKeyStore.get("acct_plain").enabled, true);
    await rm(keyFile, { recursive: true });
    await noKeyStore.save();
    const generated = await readFile(keyFile, "utf8");
    assert.match(generated, /^[a-f0-9]{64}\n$/);
    const autoOpened = await new AccountStore(plainFile, {
        encryptionKey: "replace-with-32-byte-base64-key",
    }).load();
    assert.equal(autoOpened.get("acct_plain").cookie, "hatch_sess=plain; hatch_vml=value");
    await autoOpened.update("acct_plain", { enabled: false });
    assert.equal(await readFile(keyFile, "utf8"), generated);
    const ciphertext = await readFile(plainFile, "utf8");
    assert.match(JSON.parse(ciphertext).accounts[0].cookie, /^enc:v1:/);
    assert.ok(!ciphertext.includes("hatch_sess="));
    await rm(keyFile);
    await assert.rejects(new AccountStore(plainFile, { encryptionKey: "" }).load(), /Restore its original/);
    await assert.rejects(readFile(keyFile), { code: "ENOENT" });
    assert.equal(await readFile(plainFile, "utf8"), ciphertext);
    await Promise.all([
        migrated.update("acct_legacy", { label: "Changed" }),
        migrated.update("acct_legacy", { enabled: false }),
    ]);
    const reopened = await new AccountStore(legacyFile, { encryptionKey: ENCRYPTION_KEY }).load();
    assert.deepEqual(reopened.list(), migrated.list());
    assert.equal(reopened.get("acct_legacy").label, "Changed");
    assert.equal(reopened.get("acct_legacy").enabled, false);

    const badFile = join(dir, "bad.json");
    await writeFile(badFile, '{"accounts":"nope"}');
    const badStore = new AccountStore(badFile);
    await assert.rejects(badStore.load(), /accounts/);

    console.log("accounts store ok");
} finally {
    await rm(dir, { recursive: true, force: true });
}
