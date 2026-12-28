import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { DATA_DIR } from "../config/settings.mjs";

const RELEASE_API = "https://api.github.com/repos/XTLS/Xray-core/releases/latest";
const BINARY_NAME = process.platform === "win32" ? "xray.exe" : "xray";
const ASSETS = {
    "win32-x64": "Xray-windows-64.zip",
    "win32-arm64": "Xray-windows-arm64-v8a.zip",
    "win32-ia32": "Xray-windows-32.zip",
    "linux-x64": "Xray-linux-64.zip",
    "linux-arm64": "Xray-linux-arm64-v8a.zip",
    "linux-arm": "Xray-linux-arm32-v7a.zip",
    "darwin-x64": "Xray-macos-64.zip",
    "darwin-arm64": "Xray-macos-arm64-v8a.zip",
};
const MAX_DOWNLOAD = 100 * 1024 * 1024;
let downloading = null;

export function autoDownloadEnabled() {
    return ["1", "true", "yes", "on"].includes(
        String(process.env.MUSE_XRAY_AUTO_DOWNLOAD ?? "")
            .trim()
            .toLowerCase(),
    );
}

export function xrayAssetFor(platform = process.platform, arch = process.arch) {
    const asset = ASSETS[`${platform}-${arch}`];
    if (!asset)
        throw Error(`Xray auto-download is not supported for ${platform}/${arch}`);
    return { asset, binaryName: platform === "win32" ? "xray.exe" : "xray" };
}

export function managedXrayPath() {
    return join(DATA_DIR, "xray", BINARY_NAME);
}

export function extractZipEntry(zip, matcher) {
    const buf = Buffer.from(zip);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw Error("invalid Xray zip: missing central directory");
    const count = buf.readUInt16LE(eocd + 10);
    let offset = buf.readUInt32LE(eocd + 16);
    for (let i = 0; i < count; i++) {
        if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50)
            throw Error("invalid Xray zip: corrupt central directory");
        const method = buf.readUInt16LE(offset + 10);
        const compressedSize = buf.readUInt32LE(offset + 20);
        const nameLen = buf.readUInt16LE(offset + 28);
        const extraLen = buf.readUInt16LE(offset + 30);
        const commentLen = buf.readUInt16LE(offset + 32);
        const localOffset = buf.readUInt32LE(offset + 42);
        const name = buf
            .subarray(offset + 46, offset + 46 + nameLen)
            .toString("utf8");
        const base = name.split(/[\\/]/).pop();
        if (matcher(base, name)) {
            if (buf.readUInt32LE(localOffset) !== 0x04034b50)
                throw Error("invalid Xray zip: corrupt local header");
            const localNameLen = buf.readUInt16LE(localOffset + 26);
            const localExtraLen = buf.readUInt16LE(localOffset + 28);
            const start = localOffset + 30 + localNameLen + localExtraLen;
            const compressed = buf.subarray(start, start + compressedSize);
            if (method === 0) return compressed;
            if (method === 8) return inflateRawSync(compressed);
            throw Error(`unsupported Xray zip compression method ${method}`);
        }
        offset += 46 + nameLen + extraLen + commentLen;
    }
    return null;
}

async function downloadXray() {
    const { asset, binaryName } = xrayAssetFor();
    const headers = {
        "User-Agent": "muse-gateway-xray-downloader",
        Accept: "application/vnd.github+json",
    };
    const releaseRes = await fetch(RELEASE_API, {
        headers,
        signal: AbortSignal.timeout(30000),
    });
    if (!releaseRes.ok)
        throw Error(
            `could not resolve Xray release (GitHub HTTP ${releaseRes.status})`,
        );
    const release = await releaseRes.json();
    const file = release?.assets?.find((entry) => entry.name === asset);
    if (!file?.browser_download_url)
        throw Error(`Xray release ${release?.tag_name ?? ""} has no ${asset} asset`);
    if (Number(file.size) > MAX_DOWNLOAD)
        throw Error("Xray download is unexpectedly large");
    const res = await fetch(file.browser_download_url, {
        headers: { "User-Agent": "muse-gateway-xray-downloader" },
        signal: AbortSignal.timeout(120000),
    });
    if (!res.ok)
        throw Error(`could not download Xray (GitHub HTTP ${res.status})`);
    const zip = Buffer.from(await res.arrayBuffer());
    if (zip.length > MAX_DOWNLOAD) throw Error("Xray download is too large");
    const digest = String(file.digest ?? "");
    if (digest.startsWith("sha256:")) {
        const actual = createHash("sha256").update(zip).digest("hex");
        if (actual !== digest.slice(7).toLowerCase())
            throw Error("Xray download checksum mismatch");
    }
    const binary = extractZipEntry(zip, (base) => base === binaryName);
    if (!binary) throw Error(`Xray zip did not contain ${binaryName}`);
    const target = managedXrayPath();
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, binary, { mode: 0o755 });
    await rename(tmp, target);
    await writeFile(
        join(dirname(target), "version.json"),
        JSON.stringify({
            asset,
            tag: release.tag_name ?? null,
            digest: digest || null,
            downloaded_at_ms: Date.now(),
        }, null, 2) + "\n",
    );
    return target;
}

export async function resolveManagedXray() {
    const target = managedXrayPath();
    if (existsSync(target)) return target;
    if (!autoDownloadEnabled()) return null;
    if (!downloading) {
        downloading = downloadXray().finally(() => {
            downloading = null;
        });
    }
    return downloading;
}

export async function managedXrayInfo() {
    const path = managedXrayPath();
    let version = null;
    try {
        const raw = await readFile(join(dirname(path), "version.json"), "utf8");
        version = JSON.parse(raw);
    } catch {}
    return {
        installed: existsSync(path),
        path,
        auto_download: autoDownloadEnabled(),
        version: version?.tag ?? null,
    };
}
