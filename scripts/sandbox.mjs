// Sync local folders with the Muse workspace through the gateway admin API.
import { loadEnv } from "../src/config/env.mjs";

loadEnv();

const BASE = (process.env.MUSE_BASE_URL ?? "http://127.0.0.1:18610").replace(
    /\/+$/,
    "",
);
const KEY =
    process.env.MUSE_ADMIN_KEY ??
    process.env.MUSE_API_KEY ??
    process.env.KEY ??
    "";
const H = {
    Authorization: "Bearer " + KEY,
    "Content-Type": "application/json",
};

async function call(method, path, body) {
    const r = await fetch(BASE + path, {
        method,
        headers: H,
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || j?.ok === false)
        throw Error(j?.error?.message ?? `HTTP ${r.status}`);
    return j;
}

const [cmd, a, b] = process.argv.slice(2);
try {
    if (cmd === "list") {
        const j = await call(
            "GET",
            "/admin/fs/list?path=" + encodeURIComponent(a ?? "workspace"),
        );
        const entries = j.result?.entries ?? [];
        for (const e of entries)
            console.log(
                `${e.type === "directory" ? "d" : "-"} ${e.size != null ? String(e.size).padStart(10) : "          "} ${e.modifiedAt ?? ""} ${e.name}`,
            );
    } else if (cmd === "push") {
        if (!a || !b)
            throw Error(
                "usage: node scripts/sandbox.mjs push <local_dir> <remote_dir> [--dry]",
            );
        const j = await call("POST", "/admin/fs/sync", {
            direction: "push",
            local_dir: a,
            remote_dir: b,
            dry_run: process.argv.includes("--dry"),
        });
        console.log(
            JSON.stringify({
                direction: j.result.direction,
                remote_dir: j.result.remote_dir,
                count: j.result.count,
                dry_run: j.result.dry_run,
                files: j.result.files.map((f) => f.path),
            }),
        );
    } else if (cmd === "pull") {
        if (!a || !b)
            throw Error(
                "usage: node scripts/sandbox.mjs pull <remote_dir> <local_dir> [--dry]",
            );
        const j = await call("POST", "/admin/fs/sync", {
            direction: "pull",
            remote_dir: a,
            local_dir: b,
            dry_run: process.argv.includes("--dry"),
        });
        console.log(
            JSON.stringify({
                direction: j.result.direction,
                remote_dir: j.result.remote_dir,
                count: j.result.count,
                dry_run: j.result.dry_run,
                files: j.result.files.map((f) => f.path),
            }),
        );
    } else {
        console.log(
            "usage:\n  node scripts/sandbox.mjs list [remote_dir]\n  node scripts/sandbox.mjs push <local_dir> <remote_dir> [--dry]\n  node scripts/sandbox.mjs pull <remote_dir> <local_dir> [--dry]\nEnv: MUSE_ADMIN_KEY (or MUSE_API_KEY/KEY), MUSE_BASE_URL",
        );
        process.exitCode = cmd ? 1 : 0;
    }
} catch (e) {
    console.error("error:", e.message);
    process.exitCode = 1;
}
