import { createHash } from "node:crypto";
import {
    lstat,
    mkdir,
    readFile,
    readdir,
    stat,
    unlink,
    writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

export const DEFAULT_EXCLUDES = [
    "*.muse-cookie.key",
    ".git",
    "node_modules",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    "coverage",
    ".turbo",
];

export const NATIVE_EXCLUDES = [
    "cookie.txt",
    "*cookie*.txt",
    "*.cookie",
    ".gitignore",
    ".gitattributes",
    ".gitmodules",
    ".env",
    ".env.*",
    ".env-*",
    ".envrc",
    "**/data/*.json.*.tmp",
    "**/data/*.jsonl.*.tmp",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "id_rsa*",
    "id_ed25519*",
    ".ssh",
    ".aws",
    ".opencode",
    "secret*",
    "secrets*",
    "credentials*",
    "**/data/media",
    "**/data/thread-cache.json",
    "**/data/accounts.json",
    "**/data/requests.jsonl",
    "**/data/session-usage.json",
];

const cleanSegment = (p) =>
    String(p ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");

const globRegex = (pattern) => {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
        "^" +
            escaped.replace(/\*\*\/|\*\*|\*/g, (token) =>
                token === "**/" ? "(?:.*/)?" : token === "**" ? ".*" : "[^/]*",
            ) +
            "$",
        process.platform === "win32" ? "i" : "",
    );
};

function excludeMatcher(patterns) {
    const list = (Array.isArray(patterns) ? patterns : [])
        .filter((p) => typeof p === "string" && p.trim())
        .map((p) => cleanSegment(p));
    const rules = list.map((p) => ({
        hasSlash: p.includes("/"),
        re: globRegex(p),
    }));
    return (rel) => {
        const segs = rel.split("/");
        return rules.some((r) =>
            r.hasSlash ? r.re.test(rel) : segs.some((seg) => r.re.test(seg)),
        );
    };
}

const MIME = {
    ".json": "application/json",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".ts": "text/typescript",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".html": "text/html",
    ".css": "text/css",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
};
const mimeFor = (name) =>
    MIME[name.slice(name.lastIndexOf(".")).toLowerCase()] ??
    "application/octet-stream";
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function hasUnsafeParent(root, rel) {
    const parts = rel.split("/");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
        cur = join(cur, parts[i]);
        const st = await lstat(cur).catch((e) => {
            if (e.code === "ENOENT") return null;
            throw e;
        });
        if (!st) return false;
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
    }
    return false;
}

function validRemote(remote) {
    if (!remote || remote.split("/").some((s) => s === "." || s === ".."))
        throw Object.assign(Error("invalid remote_dir"), { status: 400 });
    if (!/^[A-Za-z0-9._/-]+$/.test(remote))
        throw Object.assign(Error("invalid remote_dir"), { status: 400 });
    return remote;
}

function validLocalName(name) {
    return typeof name === "string" && name !== "" && name !== "." && name !== ".." &&
        !/[/\\\x00-\x1f\x7f]/.test(name) &&
        (process.platform !== "win32" ||
            (!/[:*?"<>|]|[. ]$/.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)));
}

async function walkRemote(fs, remoteDir, relPrefix, out, excluded, depth = 0, limit = Infinity) {
    if (depth > 14)
        throw Object.assign(Error("remote tree too deep (max 14)"), {
            status: 400,
        });
    const res = await fs.list(remoteDir);
    if (!Array.isArray(res?.entries))
        throw Object.assign(Error("Muse returned an invalid directory listing"), { status: 502 });
    for (const e of res.entries) {
        if (e?.name === "." || e?.name === "..") continue;
        if (!validLocalName(e?.name))
            throw Object.assign(Error("Muse returned an invalid directory entry"), { status: 502 });
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        if (excluded(rel)) continue;
        const child = `${remoteDir}/${e.name}`;
        if (e.type === "directory")
            await walkRemote(fs, child, rel, out, excluded, depth + 1, limit);
        else if (e.type === "file") {
            if (out.length >= limit)
                throw Object.assign(Error(`remote tree too large (maxFiles=${limit})`), { status: 413 });
            out.push({
                rel,
                remote: child,
                size: e.size ?? null,
                modifiedAt: e.modifiedAt ?? null,
            });
        }
    }
}

async function checkPullDestination(root, rel, dest) {
    const existing = await lstat(dest).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
    });
    if ((existing && !existing.isFile()) || (await hasUnsafeParent(root, rel)))
        throw Object.assign(Error(`unsafe path: ${rel}`), { status: 400 });
}

async function walkLocal(
    root,
    relPrefix,
    out,
    excluded,
    depth = 0,
    limit = Infinity,
) {
    if (depth > 14)
        throw Object.assign(Error("local tree too deep (max 14)"), {
            status: 400,
        });
    const entries = await readdir(relPrefix ? join(root, relPrefix) : root, {
        withFileTypes: true,
    });
    for (const d of entries) {
        const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
        if (excluded(rel) || d.isSymbolicLink()) continue;
        if (d.isDirectory())
            await walkLocal(root, rel, out, excluded, depth + 1, limit);
        else if (d.isFile()) {
            if (out.length >= limit)
                throw Object.assign(
                    Error(
                        `local project too large (maxFiles=${limit}); set MUSE_SANDBOX_MAX_FILES or exclude more`,
                    ),
                    { status: 413 },
                );
            out.push(rel);
        }
    }
}

export async function pullRemote({
    fs,
    remoteDir,
    localDir,
    exclude = [],
    dryRun = false,
    maxFiles = 2000,
    maxBytes = 32 * 1024 * 1024,
}) {
    const remote = validRemote(cleanSegment(remoteDir));
    if (!remote)
        throw Object.assign(Error("invalid remote_dir"), { status: 400 });
    const root = resolve(String(localDir ?? ""));
    if (!localDir)
        throw Object.assign(Error("local_dir is required"), { status: 400 });
    const excluded = excludeMatcher([...DEFAULT_EXCLUDES, ...exclude]);
    const files = [];
    await walkRemote(fs, remote, "", files, excluded, 0, maxFiles);
    const prefix = root.endsWith(sep) ? root : root + sep;
    const planned = [];
    let listedBytes = 0;
    for (const file of files) {
        const dest = resolve(root, file.rel);
        if (dest === root || !dest.startsWith(prefix))
            throw Object.assign(Error(`unsafe path: ${file.rel}`), { status: 400 });
        if (dryRun && (await hasUnsafeParent(root, file.rel)))
            throw Object.assign(Error(`unsafe path: ${file.rel}`), { status: 400 });
        const size = Number(file.size);
        if (Number.isFinite(size) && size > 0) listedBytes += size;
        if (listedBytes > maxBytes)
            throw Object.assign(Error(`remote tree too large (maxBytes=${maxBytes})`), { status: 413 });
        if (!dryRun) {
            await checkPullDestination(root, file.rel, dest);
        }
        planned.push({ ...file, dest });
    }

    let totalBytes = 0;
    if (!dryRun) {
        for (const file of planned) {
            try {
                file.content = await fs.read(file.remote, { maxBytes: maxBytes - totalBytes });
            } catch (error) {
                if (error.code !== "response_too_large") throw error;
                throw Object.assign(Error(`remote tree too large (maxBytes=${maxBytes})`), { status: 413 });
            }
            totalBytes += file.content.byteLength;
            if (totalBytes > maxBytes)
                throw Object.assign(Error(`remote tree too large (maxBytes=${maxBytes})`), { status: 413 });
        }

        for (const file of planned) {
            await checkPullDestination(root, file.rel, file.dest);
            await mkdir(dirname(file.dest), { recursive: true });
            await writeFile(file.dest, file.content);
        }
    }
    const pulled = planned.map((file) => ({
        path: file.rel,
        bytes: dryRun ? file.size : file.content.byteLength,
    }));
    return {
        direction: "pull",
        remote_dir: remote,
        local_dir: root,
        dry_run: dryRun,
        count: pulled.length,
        files: pulled,
    };
}

export async function pushLocal({
    fs,
    localDir,
    remoteDir,
    exclude = [],
    dryRun = false,
}) {
    const remote = validRemote(cleanSegment(remoteDir));
    if (!remote)
        throw Object.assign(Error("invalid remote_dir"), { status: 400 });
    if (!localDir)
        throw Object.assign(Error("local_dir is required"), { status: 400 });
    const root = resolve(String(localDir));
    const excluded = excludeMatcher([...DEFAULT_EXCLUDES, ...exclude]);
    const rels = [];
    await walkLocal(root, "", rels, excluded);
    const pushed = [];
    const dirs = new Set([remote]);
    if (!dryRun) await fs.mkdir(remote);
    for (const rel of rels) {
        const bytes = dryRun ? null : await readFile(resolve(root, rel));
        const remotePath = `${remote}/${rel}`;
        const slash = remotePath.lastIndexOf("/");
        const parent = slash > 0 ? remotePath.slice(0, slash) : remote;
        if (!dryRun && parent && !dirs.has(parent)) {
            await fs.mkdir(parent);
            dirs.add(parent);
        }
        if (!dryRun) await fs.write(remotePath, bytes, { mime: mimeFor(rel) });
        pushed.push({ path: rel, bytes: bytes?.length ?? (await stat(resolve(root, rel))).size });
    }
    return {
        direction: "push",
        remote_dir: remote,
        local_dir: root,
        dry_run: dryRun,
        count: pushed.length,
        files: pushed,
    };
}

export async function syncNativeProject({
    fs,
    localDir,
    remoteDir,
    manifestPath,
    onBaseline,
    exclude = [],
    dryRun = false,
    maxFiles = 2000,
    maxBytes = 32 * 1024 * 1024,
}) {
    if (!localDir)
        throw Object.assign(Error("local_dir is required"), { status: 400 });
    const root = resolve(String(localDir));
    let rootStat;
    try {
        rootStat = await stat(root);
    } catch {
        throw Object.assign(Error("local_dir does not exist"), { status: 400 });
    }
    if (!rootStat.isDirectory())
        throw Object.assign(Error("local_dir is not a directory"), {
            status: 400,
        });
    const remote = validRemote(cleanSegment(remoteDir));
    if (!remote.startsWith("workspace/projects/"))
        throw Object.assign(
            Error("remoteDir must be under workspace/projects/"),
            { status: 400 },
        );
    const manifest = validRemote(cleanSegment(manifestPath));
    if (!manifest.startsWith("workspace/"))
        throw Object.assign(Error("invalid manifest path"), { status: 400 });
    const excluded = excludeMatcher([
        ...DEFAULT_EXCLUDES,
        ...NATIVE_EXCLUDES,
        ...exclude,
    ]);
    const rels = [];
    await walkLocal(root, "", rels, excluded, 0, maxFiles);
    rels.sort();

    const localFiles = [];
    let totalBytes = 0;
    for (const rel of rels) {
        const full = resolve(root, rel);
        if (full !== root && !full.startsWith(root + sep))
            throw Object.assign(Error(`unsafe path: ${rel}`), { status: 400 });
        const st = await stat(full);
        if (!st.isFile()) continue;
        totalBytes += st.size;
        localFiles.push({
            rel,
            full,
            size: st.size,
            mtimeMs: Math.trunc(st.mtimeMs),
        });
    }
    if (localFiles.length > maxFiles)
        throw Object.assign(
            Error(
                `native sync refused: ${localFiles.length} files > maxFiles=${maxFiles} (set MUSE_SANDBOX_MAX_FILES or exclude more)`,
            ),
            { status: 413 },
        );
    if (totalBytes > maxBytes)
        throw Object.assign(
            Error(
                `native sync refused: ${totalBytes} bytes > maxBytes=${maxBytes} (set MUSE_SANDBOX_MAX_BYTES or exclude more)`,
            ),
            { status: 413 },
        );

    let old = { files: {} };
    let oldText = null;
    try {
        oldText = Buffer.from(await fs.read(manifest)).toString("utf8");
        const parsed = JSON.parse(oldText);
        if (parsed && typeof parsed === "object" && parsed.files) old = parsed;
    } catch {}

    const next = {
        version: 1,
        local_dir: root,
        remote_dir: remote,
        files: Object.create(null),
    };
    const dirs = new Set([remote]);
    if (!dryRun) {
        await fs.mkdir(remote);
    }
    let uploaded = 0;
    let skipped = 0;
    let uploadedBytes = 0;
    const uploadedPaths = [];
    for (const f of localFiles) {
        const prev = old.files?.[f.rel];
        if (
            prev &&
            prev.size === f.size &&
            prev.mtimeMs === f.mtimeMs &&
            typeof prev.sha256 === "string"
        ) {
            next.files[f.rel] = {
                sha256: prev.sha256,
                size: f.size,
                mtimeMs: f.mtimeMs,
            };
            skipped++;
            continue;
        }
        const bytes = await readFile(f.full);
        const hash = sha256(bytes);
        next.files[f.rel] = {
            sha256: hash,
            size: f.size,
            mtimeMs: f.mtimeMs,
        };
        if (prev && prev.sha256 === hash) {
            skipped++;
            continue;
        }
        if (dryRun) {
            uploaded++;
            uploadedBytes += bytes.length;
            uploadedPaths.push(f.rel);
            continue;
        }
        const remotePath = `${remote}/${f.rel}`;
        const slash = remotePath.lastIndexOf("/");
        const parent = slash > 0 ? remotePath.slice(0, slash) : remote;
        if (!dirs.has(parent)) {
            await fs.mkdir(parent);
            dirs.add(parent);
        }
        await fs.write(remotePath, bytes, { mime: mimeFor(f.rel) });
        uploaded++;
        uploadedBytes += bytes.length;
        uploadedPaths.push(f.rel);
    }
    if (!dryRun) {
        const nextText = JSON.stringify(next);
        if (nextText !== oldText) {
            await fs.mkdir(dirname(manifest));
            await fs.write(manifest, Buffer.from(nextText), {
                mime: "application/json",
            });
        }
    }
    onBaseline?.(next);
    const current = new Set(localFiles.map((f) => f.rel));
    const stale = Object.keys(old.files ?? {}).filter((k) => !current.has(k));
    return {
        direction: "native-sync",
        local_dir: root,
        remote_dir: remote,
        manifest,
        dry_run: dryRun,
        count: localFiles.length,
        uploaded,
        skipped,
        bytes_uploaded: uploadedBytes,
        total_bytes: totalBytes,
        stale: stale.length,
        files: uploadedPaths,
    };
}

export async function pullNativeChanges({
    fs,
    localDir,
    remoteDir,
    manifestPath,
    baseline,
    exclude = [],
    since = 0,
    maxFiles = 2000,
    maxBytes = 32 * 1024 * 1024,
}) {
    if (!localDir)
        throw Object.assign(Error("local_dir is required"), { status: 400 });
    const root = resolve(String(localDir));
    const rootStat = await stat(root).catch(() => null);
    if (!rootStat?.isDirectory())
        throw Object.assign(Error("local_dir is not a directory"), {
            status: 400,
        });
    const remote = validRemote(cleanSegment(remoteDir));
    if (!remote.startsWith("workspace/projects/"))
        throw Object.assign(
            Error("remoteDir must be under workspace/projects/"),
            { status: 400 },
        );
    const manifest = validRemote(cleanSegment(manifestPath));
    if (!manifest.startsWith("workspace/"))
        throw Object.assign(Error("invalid manifest path"), { status: 400 });
    const excluded = excludeMatcher([
        ...DEFAULT_EXCLUDES,
        ...NATIVE_EXCLUDES,
        ...exclude,
    ]);
    let base;
    try {
        base = baseline ?? JSON.parse(
            Buffer.from(await fs.read(manifest)).toString("utf8"),
        );
    } catch {
        throw Object.assign(
            Error("sandbox baseline manifest missing; sync first"),
            { status: 409, code: "sandbox_conflict" },
        );
    }
    if (!base?.files || typeof base.files !== "object" || Array.isArray(base.files) ||
        base.local_dir !== root || base.remote_dir !== remote ||
        Object.keys(base.files).some((rel) =>
            !rel.split("/").every(validLocalName) || excluded(rel)))
        throw Object.assign(Error("sandbox baseline manifest invalid"), {
            status: 409,
            code: "sandbox_conflict",
        });
    const remoteFiles = [];
    await walkRemote(fs, remote, "", remoteFiles, excluded);
    const remByRel = new Map(remoteFiles.map((f) => [f.rel, f]));
    const changes = [];
    let skipped = 0;
    let bytesPulled = 0;
    for (const f of remoteFiles) {
        const prev = Object.hasOwn(base.files, f.rel) ? base.files[f.rel] : null;
        const mtime = Date.parse(f.modifiedAt ?? "") || 0;
        if (!prev && (!mtime || mtime < since)) {
            skipped++;
            continue;
        }
        const listedSize = Number(f.size);
        if (Number.isFinite(listedSize) && listedSize > maxBytes)
            throw Object.assign(
                Error(
                    `sandbox pull refused: ${f.rel} exceeds maxBytes=${maxBytes}`,
                ),
                { status: 413 },
            );
        let bytes;
        try {
            bytes = await fs.read(f.remote, { maxBytes });
        } catch (error) {
            if (error.code !== "response_too_large") throw error;
            throw Object.assign(Error(`sandbox pull refused: ${f.rel} exceeds maxBytes=${maxBytes}`), { status: 413 });
        }
        const hash = sha256(bytes);
        if (prev && prev.sha256 === hash) {
            skipped++;
            continue;
        }
        bytesPulled += bytes.length;
        if (bytesPulled > maxBytes)
            throw Object.assign(
                Error(
                    `sandbox pull refused: ${bytesPulled} bytes > maxBytes=${maxBytes}`,
                ),
                { status: 413 },
            );
        changes.push({
            rel: f.rel,
            type: prev ? "modify" : "create",
            bytes,
            sha256: hash,
        });
    }
    const deletions = Object.keys(base.files).filter(
        (rel) => !remByRel.has(rel),
    );
    if (changes.length + deletions.length > maxFiles)
        throw Object.assign(
            Error(
                `sandbox pull refused: ${changes.length + deletions.length} changes > maxFiles=${maxFiles}`,
            ),
            { status: 413 },
        );
    if (bytesPulled > maxBytes)
        throw Object.assign(
            Error(
                `sandbox pull refused: ${bytesPulled} bytes > maxBytes=${maxBytes}`,
            ),
            { status: 413 },
        );

    const conflicts = [];
    const plans = [];
    for (const c of changes) {
        const dest = resolve(root, c.rel);
        if (
            dest !== root &&
            (!dest.startsWith(root + sep) ||
                (await hasUnsafeParent(root, c.rel)))
        ) {
            conflicts.push({ path: c.rel, reason: "unsafe path" });
            continue;
        }
        const st = await lstat(dest).catch((e) => {
            if (e.code === "ENOENT") return null;
            throw e;
        });
        if (!st) {
            if (c.type === "modify") {
                conflicts.push({
                    path: c.rel,
                    reason: "local file missing",
                });
                continue;
            }
            plans.push({ ...c, dest, noop: false });
            continue;
        }
        if (st.isSymbolicLink() || !st.isFile()) {
            conflicts.push({
                path: c.rel,
                reason: "destination is not a regular file",
            });
            continue;
        }
        const cur = await readFile(dest);
        const curHash = sha256(cur);
        if (c.type === "create") {
            if (curHash === c.sha256) plans.push({ ...c, dest, noop: true });
            else
                conflicts.push({
                    path: c.rel,
                    reason: "local file already exists with different content",
                });
            continue;
        }
        if (!base.files[c.rel] || curHash !== base.files[c.rel].sha256) {
            conflicts.push({
                path: c.rel,
                reason: "local file changed during sandbox run",
            });
            continue;
        }
        plans.push({ ...c, dest, noop: false });
    }
    for (const rel of deletions) {
        const dest = resolve(root, rel);
        if (
            dest !== root &&
            (!dest.startsWith(root + sep) || (await hasUnsafeParent(root, rel)))
        ) {
            conflicts.push({ path: rel, reason: "unsafe path" });
            continue;
        }
        const st = await lstat(dest).catch((e) => {
            if (e.code === "ENOENT") return null;
            throw e;
        });
        if (!st) {
            skipped++;
            continue;
        }
        if (st.isSymbolicLink() || !st.isFile()) {
            conflicts.push({
                path: rel,
                reason: "destination is not a regular file",
            });
            continue;
        }
        const cur = await readFile(dest);
        if (!base.files[rel] || sha256(cur) !== base.files[rel].sha256) {
            conflicts.push({
                path: rel,
                reason: "local file changed during sandbox run",
            });
            continue;
        }
        plans.push({ rel, type: "delete", dest, noop: false });
    }
    if (conflicts.length)
        throw Object.assign(
            Error(
                `sandbox pull conflict: ${conflicts.map((c) => `${c.path} (${c.reason})`).join(", ")}`,
            ),
            {
                status: 409,
                code: "sandbox_conflict",
                conflicts,
            },
        );

    let created = 0;
    let modified = 0;
    let deleted = 0;
    let writtenBytes = 0;
    const applied = [];
    for (const p of plans) {
        if (p.noop) {
            skipped++;
            continue;
        }
        if (p.type === "delete") {
            await unlink(p.dest);
            deleted++;
            applied.push({ path: p.rel, type: "delete" });
            continue;
        }
        await mkdir(dirname(p.dest), { recursive: true });
        await writeFile(p.dest, p.bytes, { flag: p.type === "create" ? "wx" : "w" });
        writtenBytes += p.bytes.length;
        if (p.type === "create") created++;
        else modified++;
        applied.push({ path: p.rel, type: p.type });
    }

    const byRel = new Map(changes.map((c) => [c.rel, c]));
    const deletedSet = new Set(
        plans.filter((p) => p.type === "delete").map((p) => p.rel),
    );
    const nextFiles = Object.create(null);
    for (const f of remoteFiles) {
        if (deletedSet.has(f.rel)) continue;
        const change = byRel.get(f.rel);
        const prev = Object.hasOwn(base.files, f.rel) ? base.files[f.rel] : null;
        // Preserve the original metadata if a local edit occurred during the turn.
        if (!change && prev) {
            nextFiles[f.rel] = prev;
            continue;
        }
        const hash = change?.sha256;
        if (!hash) continue;
        const dest = resolve(root, f.rel);
        if (dest !== root && !dest.startsWith(root + sep)) continue;
        const st = await stat(dest).catch(() => null);
        if (!st?.isFile()) continue;
        nextFiles[f.rel] = {
            sha256: hash,
            size: st.size,
            mtimeMs: Math.trunc(st.mtimeMs),
        };
    }
    const next = {
        version: 1,
        local_dir: root,
        remote_dir: remote,
        files: nextFiles,
    };
    await fs.mkdir(dirname(manifest));
    await fs.write(manifest, Buffer.from(JSON.stringify(next)), {
        mime: "application/json",
    });
    return {
        direction: "native-pull",
        remote_dir: remote,
        local_dir: root,
        manifest,
        count: created + modified + deleted,
        created,
        modified,
        deleted,
        skipped,
        bytes_pulled: writtenBytes,
        files: applied,
    };
}
