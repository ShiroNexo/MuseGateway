import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const TESTS = [
    "unit/env-test.mjs",
    "unit/openai-format-test.mjs",
    "unit/accounts-test.mjs",
    "unit/pool-session-test.mjs",
    "unit/chat-recovery-test.mjs",
    "unit/wake-test.mjs",
    "unit/session-prompt-test.mjs",
    "unit/resize-test.mjs",
    "unit/sandbox-native-test.mjs",
    "unit/session-retention-test.mjs",
    "unit/stream-filter-test.mjs",
    "unit/otp-login-test.mjs",
    "unit/audio-test.mjs",
    "unit/proxy-test.mjs",
    "unit/video-test.mjs",
    "integration/chat-images-test.mjs",
    "integration/logs-test.mjs",
    "integration/tool-usage-test.mjs",
    "integration/room-replay-test.mjs",
    "integration/threads-test.mjs",
    "integration/remote-test.mjs",
    "integration/sandbox-explorer-test.mjs",
    "integration/sandbox-search-test.mjs",
    "integration/spaces-actions-test.mjs",
    "integration/smoke.mjs",
];

for (const test of TESTS) {
    process.stdout.write(`\n[test] ${test}\n`);
    const result = spawnSync(process.execPath, [join(HERE, test)], {
        cwd: join(HERE, ".."),
        env: {
            ...process.env,
            MUSE_ORIGIN: "http://127.0.0.1:1",
        },
        stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        console.error(`\n[test] failed: ${test}`);
        process.exit(result.status ?? 1);
    }
}
console.log(`\n${TESTS.length} offline test files passed.`);
