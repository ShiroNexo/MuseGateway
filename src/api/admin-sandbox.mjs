import { posix } from "node:path";
import { pool } from "../accounts/service.mjs";
import { sendError, sendJson } from "./http.mjs";

const MAX_PREVIEW_BYTES = 128 * 1024;
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_BYTES = 128 * 1024;
const MAX_SEARCH_QUERY = 200;
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const TEXT_EXTENSIONS = new Set([
    ".txt", ".md", ".markdown", ".json", ".jsonl", ".yaml", ".yml", ".toml",
    ".ini", ".cfg", ".csv", ".tsv", ".log", ".xml", ".html", ".css",
    ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rb", ".go",
    ".rs", ".java", ".c", ".h", ".cpp", ".sh", ".ps1", ".sql",
]);
const TEXT_NAMES = new Set(["readme", "license", "makefile", "dockerfile", ".gitignore"]);
const utf8 = new TextDecoder("utf-8", { fatal: true });

function safeSegment(name) {
    return typeof name === "string" && !!name && name !== "." && name !== ".." &&
        !/[/\\\x00-\x1f\x7f]/.test(name);
}

function canPreview(name) {
    const lower = name.toLowerCase();
    return TEXT_NAMES.has(lower) || TEXT_EXTENSIONS.has(posix.extname(lower));
}

function fileSize(size) {
    return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

function parseIntParam(value, fallback, min, max) {
    if (value == null || value === "") return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(n)));
}

function snippetFor(line, index) {
    if (line.length <= 500) return line;
    const start = Math.max(0, index - 120);
    return line.slice(start, start + 500);
}

async function searchWorkspace(client, root, { query, caseSensitive, maxResults, maxFiles }) {
    const needle = caseSensitive ? query : query.toLowerCase();
    const results = [];
    const stack = [root];
    let scannedFiles = 0;
    let scannedDirs = 0;
    let hitFileLimit = false;
    while (stack.length && results.length < maxResults) {
        const dir = stack.pop();
        const listing = await client.fsList(dir);
        if (!Array.isArray(listing?.entries))
            throw Object.assign(Error("invalid folder listing"), { status: 502 });
        scannedDirs += 1;
        const entries = listing.entries
            .filter((entry) => safeSegment(entry?.name))
            .sort((a, b) => {
                const dirA = a.type === "directory" ? 0 : 1;
                const dirB = b.type === "directory" ? 0 : 1;
                return dirA - dirB || String(a.name).localeCompare(String(b.name));
            });
        for (const entry of entries) {
            if (results.length >= maxResults) break;
            const full = dir + "/" + entry.name;
            if (entry.type === "directory") {
                if (!SKIP_DIRS.has(entry.name)) stack.push(full);
                continue;
            }
            if (entry.type !== "file" || !canPreview(entry.name)) continue;
            const size = fileSize(entry.size);
            if (size === null || size > MAX_SEARCH_BYTES) continue;
            if (scannedFiles >= maxFiles) {
                hitFileLimit = true;
                break;
            }
            scannedFiles += 1;
            let bytes;
            try {
                bytes = await client.fsRaw(full, { maxBytes: MAX_SEARCH_BYTES });
            } catch {
                continue;
            }
            let text;
            try {
                text = utf8.decode(bytes);
            } catch {
                continue;
            }
            if (text.includes("\0")) continue;
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length && results.length < maxResults; i++) {
                const line = lines[i];
                const haystack = caseSensitive ? line : line.toLowerCase();
                const index = haystack.indexOf(needle);
                if (index < 0) continue;
                results.push({
                    path: full,
                    line: i + 1,
                    column: index + 1,
                    text: snippetFor(line, index),
                    size,
                });
            }
        }
        if (hitFileLimit) break;
    }
    results.sort(
        (a, b) =>
            a.path.localeCompare(b.path) ||
            a.line - b.line ||
            a.column - b.column,
    );
    return {
        path: root,
        query,
        case_sensitive: caseSensitive,
        results,
        scanned_files: scannedFiles,
        scanned_dirs: scannedDirs,
        truncated: hitFileLimit || results.length >= maxResults,
    };
}

export async function handleAdminSandbox(req, res, url) {
    const listing = url.pathname === "/admin/sandbox/entries";
    const preview = url.pathname === "/admin/sandbox/preview";
    const download = url.pathname === "/admin/sandbox/download";
    const search = url.pathname === "/admin/sandbox/search";
    if (req.method !== "GET" || (!listing && !preview && !download && !search))
        return sendError(res, 404, "Unknown sandbox route");

    const path = url.searchParams.get("path") ?? (listing || search ? "workspace" : "");
    const parts = path.split("/");
    if (parts[0] !== "workspace" || !parts.every(safeSegment))
        return sendError(res, 400, "Choose a path inside workspace");

    const id = url.searchParams.get("account_id");
    if (!id) return sendError(res, 400, "Choose a sandbox account");
    const account = pool.accounts.find((entry) => entry.id === id && entry.enabled);
    if (!account) return sendError(res, 404, "Sandbox account is unavailable");

    if (preview && !canPreview(parts.at(-1)))
        return sendError(res, 415, "Preview is available for supported text files");

    const searchOptions = search
        ? {
              query: (url.searchParams.get("query") ?? "").trim(),
              caseSensitive: ["1", "true"].includes(
                  (url.searchParams.get("case_sensitive") ?? "").toLowerCase(),
              ),
              maxResults: parseIntParam(url.searchParams.get("max_results"), 50, 1, 200),
              maxFiles: parseIntParam(url.searchParams.get("max_files"), 500, 1, 2000),
          }
        : null;
    if (search && (!searchOptions.query || searchOptions.query.length > MAX_SEARCH_QUERY))
        return sendError(
            res,
            400,
            `Search query must be a non-empty string up to ${MAX_SEARCH_QUERY} characters`,
        );

    const maxBytes = download ? MAX_DOWNLOAD_BYTES : MAX_PREVIEW_BYTES;
    const sizeError = download ? "The download limit is 8 MiB" : "The preview limit is 128 KiB";
    try {
        return await account.exclusive(async () => {
            if (res.destroyed) return;
            if (!pool.accounts.includes(account) || !account.enabled)
                return sendError(res, 404, "Sandbox account is unavailable");
            const client = await account.connect();
            if (listing) {
                const result = await client.fsList(path);
                if (!Array.isArray(result?.entries))
                    return sendError(res, 502, "Muse returned an invalid folder listing");
                const entries = result.entries.filter((entry) => safeSegment(entry?.name))
                    .map((entry) => {
                        const size = fileSize(entry.size);
                        return {
                            name: entry.name,
                            type: entry.type,
                            size,
                            modified_at: entry.modifiedAt ?? null,
                            downloadable: entry.type === "file" && (size === null || size <= MAX_DOWNLOAD_BYTES),
                            previewable: entry.type === "file" && canPreview(entry.name) &&
                                (size === null || size <= MAX_PREVIEW_BYTES),
                        };
                    });
                return sendJson(res, 200, { path, entries });
            }
            if (search)
                return sendJson(
                    res,
                    200,
                    await searchWorkspace(client, path, searchOptions),
                );

            const stat = await client.fsStat({ path });
            if (stat?.kind !== "file")
                return sendError(res, 415, "Choose a regular file");
            const size = fileSize(stat.size);
            if (size === null)
                return sendError(res, 502, "Muse did not report a file size");
            if (size > maxBytes)
                return sendError(res, 413, sizeError);

            const bytes = await client.fsRaw(path, { maxBytes });
            if (download) {
                const filename = encodeURIComponent(parts.at(-1)).replace(/[!'()*]/g,
                    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase());
                res.writeHead(200, {
                    "Content-Type": "application/octet-stream",
                    "Content-Length": bytes.byteLength,
                    "Content-Disposition": "attachment; filename*=UTF-8''" + filename,
                    "X-Content-Type-Options": "nosniff",
                });
                return res.end(bytes);
            }
            let text;
            try {
                text = utf8.decode(bytes);
            } catch {
                return sendError(res, 415, "This file is not UTF-8 text");
            }
            if (text.includes("\0"))
                return sendError(res, 415, "This file contains binary data");
            return sendJson(res, 200, {
                path,
                size: bytes.byteLength,
                modified_at: stat.modified_ms ?? null,
                text,
            });
        });
    } catch (error) {
        if (error.code === "response_too_large")
            return sendError(res, 413, sizeError);
        if (error.status === 404 || error.code === "not_found")
            return sendError(res, 404, "The sandbox path could not be found");
        if (search)
            return sendError(
                res,
                502,
                "Muse could not search this sandbox path. Check the account connection and try again.",
            );
        return sendError(res, 502, "Muse could not open this sandbox path. Check the account connection and try again.");
    }
}
