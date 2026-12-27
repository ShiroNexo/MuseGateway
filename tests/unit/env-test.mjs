import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
    console.log("env loader ok");
} finally {
    delete process.env.MUSE_ENV_TEST_A;
    delete process.env.MUSE_ENV_TEST_B;
    delete process.env.MUSE_ENV_TEST_C;
    await rm(dir, { recursive: true, force: true });
}
