import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "muse-sandbox-search-test-"));
const adminKey = "search-test-admin";
const clientKey = "search-test-client";
Object.assign(process.env, {
    MUSE_API_KEYS: clientKey,
    MUSE_ADMIN_KEY: adminKey,
    MUSE_DATA_DIR: dir,
    MUSE_ACCOUNTS_FILE: join(dir, "accounts.json"),
    MUSE_REQUESTS_LOG_FILE: join(dir, "requests.jsonl"),
    MUSE_THREAD_CACHE_FILE: join(dir, "threads.json"),
    MUSE_SESSION_USAGE_FILE: join(dir, "usage.json"),
    MUSE_MEDIA_DIR: join(dir, "media"),
    MUSE_COOKIE_FILE: join(dir, "no-cookie.txt"),
});

const files = new Map([
    ["workspace/notes.md", Buffer.from("Alpha\nNeedle beta\n")],
    ["workspace/project/src/App.tsx", Buffer.from("const needle = 1;\n")],
    ["workspace/project/node_modules/pkg/a.js", Buffer.from("needle\n")],
    ["workspace/secret.json", Buffer.from('{"value":"NEEDLE"}\n')],
    ["workspace/huge.txt", Buffer.alloc(128 * 1024 + 1, 0x6e)],
    ["workspace/binary.dat", Buffer.from([0, 1, 2, 3])],
]);
const dirs = new Set(["workspace", "workspace/project", "workspace/project/src", "workspace/project/node_modules", "workspace/project/node_modules/pkg"]);

let server;
try {
    const { pool } = await import("../../src/accounts/service.mjs");
    const { handleRequest } = await import("../../src/api/router.mjs");

    pool.accounts = [
        {
            id: "acc-search",
            label: "Search",
            enabled: true,
            connected: true,
            exclusive: (run) => run(),
            connect: async () => ({
                async fsList(path) {
                    if (!dirs.has(path)) {
                        if (files.has(path))
                            throw Object.assign(Error("not a folder"), { status: 400 });
                        throw Object.assign(Error("missing"), { status: 404 });
                    }
                    const entries = new Map();
                    for (const name of dirs) {
                        if (!name.startsWith(path + "/")) continue;
                        const rest = name.slice(path.length + 1);
                        if (!rest.includes("/"))
                            entries.set(rest, { name: rest, type: "directory", size: 0 });
                    }
                    for (const [file, bytes] of files) {
                        if (!file.startsWith(path + "/")) continue;
                        const rest = file.slice(path.length + 1);
                        if (rest.includes("/")) continue;
                        entries.set(rest, {
                            name: rest,
                            type: "file",
                            size: bytes.length,
                            modifiedAt: "2026-01-01T00:00:00Z",
                        });
                    }
                    return { entries: [...entries.values()] };
                },
                async fsStat({ path }) {
                    const bytes = files.get(path);
                    if (bytes) return { kind: "file", size: bytes.length, modified_ms: 1700000000000 };
                    if (dirs.has(path)) return { kind: "directory", size: 0 };
                    throw Object.assign(Error("missing"), { status: 404 });
                },
                async fsRaw(path, { maxBytes }) {
                    const bytes = files.get(path);
                    if (!bytes) throw Object.assign(Error("missing"), { status: 404 });
                    if (bytes.length > maxBytes)
                        throw Object.assign(Error("too large"), { code: "response_too_large" });
                    return bytes;
                },
            }),
        },
    ];

    server = http.createServer(handleRequest).listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port + "/admin/sandbox/search";
    async function search(params, status, key = adminKey, method = "GET") {
        const response = await fetch(base + "?" + new URLSearchParams(params), {
            method,
            headers: key ? { Authorization: "Bearer " + key } : {},
        });
        const body = await response.json();
        assert.equal(response.status, status, JSON.stringify(body));
        return body;
    }

    await search({ account_id: "acc-search", query: "needle" }, 401, "");
    await search({ account_id: "acc-search", query: "needle" }, 401, clientKey);
    await search({ account_id: "acc-search", query: "needle" }, 404, adminKey, "POST");
    await search({ account_id: "missing", query: "needle" }, 404);
    await search({ account_id: "acc-search", query: "" }, 400);
    await search({ account_id: "acc-search", query: "x".repeat(201) }, 400);
    await search({ account_id: "acc-search", path: "workspace/../other", query: "needle" }, 400);

    let result = await search({ account_id: "acc-search", query: "needle" }, 200);
    assert.equal(result.path, "workspace");
    assert.equal(result.case_sensitive, false);
    assert.deepEqual(result.results.map((item) => [item.path, item.line, item.column]), [
        ["workspace/notes.md", 2, 1],
        ["workspace/project/src/App.tsx", 1, 7],
        ["workspace/secret.json", 1, 11],
    ]);
    assert.equal(result.scanned_files, 3);
    assert.equal(result.scanned_dirs, 3);
    assert.equal(result.truncated, false);
    assert.equal(result.results[0].text, "Needle beta");

    result = await search({ account_id: "acc-search", query: "Needle", case_sensitive: "true" }, 200);
    assert.deepEqual(result.results.map((item) => item.path), ["workspace/notes.md"]);

    result = await search({ account_id: "acc-search", query: "needle", max_results: "1" }, 200);
    assert.equal(result.results.length, 1);
    assert.equal(result.truncated, true);

    result = await search({ account_id: "acc-search", path: "workspace/project", query: "needle" }, 200);
    assert.deepEqual(result.results.map((item) => item.path), ["workspace/project/src/App.tsx"]);
    assert.equal(result.scanned_dirs, 2);

    result = await search({ account_id: "acc-search", query: "not-present-anywhere" }, 200);
    assert.deepEqual(result.results, []);

    await search({ account_id: "acc-search", path: "workspace/missing", query: "needle" }, 404);
    await search({ account_id: "acc-search", path: "workspace/notes.md", query: "needle" }, 502);

    console.log("Sandbox search checks passed.");
} finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rm(dir, { recursive: true, force: true });
}
