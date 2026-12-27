import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PROJECT_ROOT } from "../src/config/paths.mjs";
import { AccountStore } from "../src/accounts/accounts.mjs";
import { loadEnv } from "../src/config/env.mjs";
import { loadLegacyAccounts } from "../src/accounts/legacy-accounts.mjs";

loadEnv();

const DATA_DIR = resolve(PROJECT_ROOT, process.env.MUSE_DATA_DIR ?? "data");
const cookieFile = resolve(PROJECT_ROOT, process.env.MUSE_COOKIE_FILE ?? "cookie.txt");
const storeFile = resolve(
    PROJECT_ROOT,
    process.env.MUSE_ACCOUNTS_FILE ?? join("data", "accounts.json"),
);
const encryptionKey = process.env.MUSE_COOKIE_ENCRYPTION_KEY;
const scrub = process.argv.includes("--scrub");

const store = new AccountStore(storeFile, { encryptionKey });
await store.load();
if (store.persisted) {
    console.error(
        `Encrypted account store already exists at ${storeFile}; migration aborted.`,
    );
    process.exit(1);
}

const legacy = await loadLegacyAccounts({ cookieFile });
if (!legacy.length) {
    console.error(`No legacy cookies found in environment or ${cookieFile}.`);
    process.exit(1);
}
store.seedLegacy(legacy);
await store.save();

const raw = await readFile(storeFile, "utf8");
const parsed = JSON.parse(raw);
if (
    parsed.version !== 2 ||
    parsed.cookie_encryption !== "aes-256-gcm" ||
    !parsed.accounts.every(
        (account) =>
            typeof account.cookie === "string" &&
            account.cookie.startsWith("enc:v1:"),
    ) ||
    raw.includes("hatch_sess=")
) {
    console.error("Encrypted store verification failed.");
    process.exit(1);
}
const verifier = new AccountStore(storeFile, { encryptionKey });
await verifier.load();
if (verifier.list().length !== legacy.length) {
    console.error("Encrypted store round-trip verification failed.");
    process.exit(1);
}
if (scrub) {
    await writeFile(
        cookieFile,
        "# Legacy cookies migrated to the encrypted account store. This file is no longer used and can be deleted.\n",
        { mode: 0o600 },
    );
}
console.log(
    `Migrated ${verifier.list().length} account(s) from ${cookieFile} to encrypted ${storeFile}.` +
        (scrub ? " Legacy cookie file scrubbed." : ""),
);
console.log(`Data directory: ${DATA_DIR}`);
