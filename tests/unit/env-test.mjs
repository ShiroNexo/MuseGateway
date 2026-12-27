import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnv } from "../../src/config/env.mjs";

const dir = await mkdtemp(join(tmpdir(), "muse-env-test-"));
try {
    delete process.env.MUSE_ENV_TEST_A;
    delete process.env.MUSE_ENV_TEST_B;
    delete process.env.MUSE_ENV_TEST_C;
    process.env.MUSE_ENV_TEST_C = "existing";
    const file = join(dir, ".env");
    await writeFile(
        file,
        [
            "# comment",
            "",
            "export MUSE_ENV_TEST_A = plain # trailing comment",
            'MUSE_ENV_TEST_B="line1\\nline2"',
            "MUSE_ENV_TEST_C=from-file",
            "INVALID LINE",
            "",
        ].join("\n"),
    );
    assert.equal(loadEnv(file), true);
    assert.equal(process.env.MUSE_ENV_TEST_A, "plain");
    assert.equal(process.env.MUSE_ENV_TEST_B, "line1\nline2");
    assert.equal(process.env.MUSE_ENV_TEST_C, "existing");
    assert.equal(loadEnv(join(dir, "missing.env")), false);
    const script = join(import.meta.dirname, "../../scripts/setup.mjs");
    const setup = () => execFileSync(process.execPath, [script], { cwd: dir, encoding: "utf8" });
    await copyFile(new URL("../../.env.example", import.meta.url), join(dir, ".env.example"));
    const original = await readFile(file, "utf8");
    setup();
    assert.equal(await readFile(file, "utf8"), original);
    await rm(file);
    const output = setup();
    const config = await readFile(file, "utf8");
    const api = config.match(/^MUSE_API_KEY=([a-f0-9]{64})$/m)?.[1];
    const admin = config.match(/^MUSE_ADMIN_KEY=([a-f0-9]{64})$/m)?.[1];
    assert.ok(api && admin && api !== admin);
    assert.ok(!output.includes(api) && !output.includes(admin));
    setup();
    assert.equal(await readFile(file, "utf8"), config);
    console.log("env loader ok");
} finally {
    delete process.env.MUSE_ENV_TEST_A;
    delete process.env.MUSE_ENV_TEST_B;
    delete process.env.MUSE_ENV_TEST_C;
    await rm(dir, { recursive: true, force: true });
}
