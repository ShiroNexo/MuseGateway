import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pullNativeChanges, pullRemote, syncNativeProject } from "../../src/sandbox/sandbox-sync.mjs";

function fakeFs() {
    const files = new Map();
    const dirs = new Set();
    let tick = Date.now();
    const addDirs = (p) => {
        const parts = p.split("/").filter(Boolean);
        let cur = "";
        for (const part of parts) {
            cur = cur ? `${cur}/${part}` : part;
            dirs.add(cur);
        }
    };
    const parent = (p) => p.slice(0, p.lastIndexOf("/"));
    const fs = {
        files,
        async mkdir(p) {
            addDirs(p);
        },
        async write(p, bytes) {
            addDirs(parent(p));
            files.set(p, {
                bytes: Buffer.from(bytes),
                modifiedAt: new Date(tick++).toISOString(),
            });
        },
        async read(p) {
            const f = files.get(p);
            if (!f) throw Error(`missing remote file ${p}`);
            return f.bytes;
        },
        async list(p) {
            if (!dirs.has(p)) throw Error(`missing remote dir ${p}`);
            const out = new Map();
            for (const d of dirs) {
                if (!d.startsWith(p + "/")) continue;
                const rest = d.slice(p.length + 1);
                if (!rest.includes("/") && rest)
                    out.set(rest, {
                        name: rest,
                        type: "directory",
                    });
            }
            for (const [fp, f] of files) {
                if (!fp.startsWith(p + "/")) continue;
                const rest = fp.slice(p.length + 1);
                if (!rest || rest.includes("/")) continue;
                out.set(rest, {
                    name: rest,
                    type: "file",
                    size: f.bytes.length,
                    modifiedAt: f.modifiedAt,
                });
            }
            return { entries: [...out.values()] };
        },
    };
    return fs;
}

const root = await mkdtemp(join(tmpdir(), "muse-native-test-"));
const remote = "workspace/projects/demo";
const manifest = "workspace/.muse-sync/demo.json";
const local = (...p) => join(root, ...p);
try {
    await mkdir(local("src"), { recursive: true });
    await writeFile(local("README.md"), "hello\n");
    await writeFile(local("src", "a.txt"), "a\n");
    await writeFile(local("cookie.txt"), "secret\n");
    await writeFile(local(".gitignore"), "node_modules\n");
    await mkdir(local("node_modules"), { recursive: true });
    await writeFile(local("node_modules", "x.js"), "x\n");

    await mkdir(local("one", "two", "data"), { recursive: true });
    await writeFile(local("one", "two", "data", "accounts.json"), "private");
    await writeFile(local("one", "two", "data", "thread-cache.json.1.tmp"), "private");
    await writeFile(local(".env-backup"), "private");
    const fs = fakeFs();
    const args = {
        fs,
        localDir: root,
        remoteDir: remote,
        manifestPath: manifest,
    };
    const first = await syncNativeProject(args);
    assert.equal(first.count, 2);
    assert.equal(first.uploaded, 2);
    assert.equal(first.skipped, 0);
    assert.ok(fs.files.has(`${remote}/README.md`));
    assert.ok(fs.files.has(`${remote}/src/a.txt`));
    assert.ok(!fs.files.has(`${remote}/cookie.txt`));
    assert.ok(!fs.files.has(`${remote}/.gitignore`));
    assert.ok(!fs.files.has(`${remote}/node_modules/x.js`));

    let baseline;
    const second = await syncNativeProject({
        ...args, onBaseline: (value) => { baseline = value; },
    });
    assert.equal(second.uploaded, 0);
    assert.equal(second.skipped, 2);

    fs.files.get(`${remote}/README.md`).bytes = Buffer.from("remote\n");
    fs.files.get(`${remote}/README.md`).modifiedAt = new Date(
        Date.now() + 5000,
    ).toISOString();
    fs.files.set(`${remote}/src/new.txt`, {
        bytes: Buffer.from("new\n"),
        modifiedAt: new Date(Date.now() + 6000).toISOString(),
    });
    fs.files.delete(`${remote}/src/a.txt`);
    fs.files.set(`${remote}/stale.txt`, {
        bytes: Buffer.from("old\n"),
        modifiedAt: new Date(Date.now() - 60000).toISOString(),
    });

    const altered = JSON.parse(JSON.stringify(baseline));
    altered.files["cookie.txt"] = altered.files["README.md"];
    await fs.write(manifest, JSON.stringify(altered));
    await assert.rejects(pullNativeChanges(args), { code: "sandbox_conflict" });
    const pulled = await pullNativeChanges({
        ...args,
        baseline,
        since: Date.now(),
    });
    assert.equal(await readFile(local("cookie.txt"), "utf8"), "secret\n");
    assert.equal(pulled.modified, 1);
    assert.equal(pulled.created, 1);
    assert.equal(pulled.deleted, 1);
    assert.equal(await readFile(local("README.md"), "utf8"), "remote\n");
    assert.equal(await readFile(local("src", "new.txt"), "utf8"), "new\n");
    await assert.rejects(readFile(local("src", "a.txt")));
    await assert.rejects(readFile(local("stale.txt")));

    const list = fs.list;
    fs.list = async () => ({ unexpected: [] });
    await assert.rejects(pullNativeChanges(args), { status: 502 });
    assert.equal(await readFile(local("README.md"), "utf8"), "remote\n");
    assert.equal(await readFile(local("src", "new.txt"), "utf8"), "new\n");
    fs.list = async () => ({ entries: [{ name: "nested/file.txt", type: "file" }] });
    await assert.rejects(pullNativeChanges(args), { status: 502 });
    fs.list = list;

    const pullDir = local("manual-pull");
    await mkdir(pullDir);
    const pullArgs = {
        remoteDir: "workspace/backup",
        localDir: pullDir,
        maxBytes: 4,
        fs: {
            list: async () => ({ entries: [
                { type: "file", name: "first.txt", size: 1 },
                { type: "file", name: "second.txt", size: 1 },
            ] }),
            read: async (path, { maxBytes }) => {
                if (path.endsWith("/first.txt")) {
                    assert.equal(maxBytes, 4);
                    return Buffer.from("ab");
                }
                assert.equal(maxBytes, 2);
                throw Object.assign(Error("too large"), { code: "response_too_large" });
            },
        },
    };
    await assert.rejects(pullRemote(pullArgs), { status: 413 });
    await assert.rejects(readFile(join(pullDir, "first.txt")), { code: "ENOENT" });
    pullArgs.fs.read = async () => Buffer.from("ab");
    const backup = await pullRemote(pullArgs);
    assert.deepEqual(backup.files, [{ path: "first.txt", bytes: 2 }, { path: "second.txt", bytes: 2 }]);
    assert.equal(await readFile(join(pullDir, "second.txt"), "utf8"), "ab");

    fs.files.get(`${remote}/README.md`).bytes = Buffer.from("remote 2\n");
    await writeFile(local("README.md"), "local edit\n");
    await assert.rejects(
        pullNativeChanges({ ...args, since: Date.now() }),
        (e) => e.status === 409 && e.code === "sandbox_conflict",
    );
    assert.equal(await readFile(local("README.md"), "utf8"), "local edit\n");
    assert.equal(dirname(manifest), "workspace/.muse-sync");
    console.log("sandbox-native-test ok");
} finally {
    await rm(root, { recursive: true, force: true });
}
