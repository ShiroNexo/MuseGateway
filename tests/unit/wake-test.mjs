import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "muse-wake-test-"));
process.env.MUSE_DATA_DIR = dir;
process.env.MUSE_PROXY_URI = "";
process.env.MUSE_ORIGIN = "https://muse.ai";
const originalFetch = globalThis.fetch;
const calls = [];
try {
    const { wakeVm } = await import("../../src/client/muse-client.mjs");
    globalThis.fetch = async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ status: "wake_requested" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        });
    };
    const result = await wakeVm({
        cookie: "hatch_sess=a; hatch_vml=b",
        vmId: "vm-1",
        retryCount: 2,
        attemptId: "attempt-1",
        openId: "open-1",
        awayMs: 50,
    });
    assert.deepEqual(result, { status: "wake_requested", statusCode: 200 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://muse.ai/api/hatch/vm/wake");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers.Origin, "https://muse.ai");
    assert.equal(calls[0].init.headers.Referer, "https://muse.ai/");
    assert.equal(calls[0].init.headers.Cookie, "hatch_sess=a; hatch_vml=b");
    assert.match(calls[0].init.headers["User-Agent"], /Chrome/);
    assert.deepEqual(JSON.parse(calls[0].init.body), {
        vm_id: "vm-1",
        retry_count: 2,
        connect_attempt_id: "attempt-1",
        wake_trigger: "mount",
        open_id: "open-1",
        away_ms: 50,
    });

    globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
    await assert.rejects(
        () => wakeVm({ cookie: "hatch_sess=x", vmId: "vm-2" }),
        /wake failed: HTTP 403 Forbidden/,
    );
    await assert.rejects(() => wakeVm({ cookie: "", vmId: "vm-2" }), /cookie required/);
    await assert.rejects(() => wakeVm({ cookie: "a=b" }), /vmId required/);
    console.log("Wake request checks passed.");
} finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
}
