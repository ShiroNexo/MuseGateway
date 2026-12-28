import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pool } from "../accounts/service.mjs";
import { PROJECT_ROOT } from "../config/paths.mjs";
import { DATA_DIR } from "../config/settings.mjs";
import { rid } from "./ids.mjs";
import { resizeImageResult } from "./images.mjs";

export const MEDIA_DIR = process.env.MUSE_MEDIA_DIR
    ? resolve(PROJECT_ROOT, process.env.MUSE_MEDIA_DIR)
    : join(DATA_DIR, "media");
await mkdir(MEDIA_DIR, { recursive: true });

export const MEDIA_TYPES = {
    webp: "image/webp",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
};

export function mediaUrl(req, name) {
    if (req.remotePolicy) return req.remotePolicy.mediaUrl(name, req);
    const base =
        process.env.MUSE_PUBLIC_BASE ||
        `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers.host}`;
    return `${base.replace(/\/$/, "")}/v1/media/${name}`;
}

export async function saveReplyImages(reply, dims, { limit = Infinity, persist = true } = {}) {
    const entries = [];
    const seen = new Set();
    for (const resources of [
        reply.resources,
        reply.done?.payload?.resources,
        reply.done?.resources,
    ]) {
        if (!Array.isArray(resources)) continue;
        for (const resource of resources) {
            if (
                resource?.kind !== "image" &&
                !String(resource?.mime_type ?? "").startsWith("image/")
            ) continue;
            let metadata;
            try {
                metadata = JSON.parse(resource.metadata ?? "{}");
            } catch {}
            const path = metadata?.path ?? resource.uri;
            if (typeof path !== "string") continue;
            const remote = path.replace(/^sandbox:\/\//, "");
            if (
                /[\\:\x00-\x1f]/.test(remote) ||
                remote.split("/").some((part) => !part || part === "." || part === "..") ||
                seen.has(remote)
            ) continue;
            seen.add(remote);

            let buf = Buffer.from(await pool.readFile(reply.account, remote));
            let mime = resource.mime_type ?? metadata?.mime_type ?? "image/webp";
            let width = metadata?.width ?? null;
            let height = metadata?.height ?? null;
            if (dims) {
                ({ buf, mime, width, height } = await resizeImageResult(
                    buf,
                    dims.width,
                    dims.height,
                ));
            }
            const ext = Object.keys(MEDIA_TYPES).find(
                (key) => MEDIA_TYPES[key] === mime,
            )
                ?? (String(mime).split("/")[1] || "webp").replace(/[^a-z0-9]/g, "");
            const name = `${rid("img_")}.${ext}`;
            if (persist) await writeFile(join(MEDIA_DIR, name), buf);
            entries.push({ name, mime, buf, width, height });
            if (entries.length >= limit) return entries;
        }
    }
    return entries;
}

export async function saveReplyVideos(
    reply,
    { limit = Infinity, persist = true } = {},
) {
    const entries = [];
    const seen = new Set();
    for (const resources of [
        reply.resources,
        reply.done?.payload?.resources,
        reply.done?.resources,
    ]) {
        if (!Array.isArray(resources)) continue;
        for (const resource of resources) {
            if (
                resource?.kind !== "video" &&
                !String(resource?.mime_type ?? "").startsWith("video/")
            )
                continue;
            let metadata;
            try {
                metadata = JSON.parse(resource.metadata ?? "{}");
            } catch {}
            const path = metadata?.path ?? resource.uri;
            if (typeof path !== "string") continue;
            const remote = path.replace(/^sandbox:\/\//, "");
            if (
                /[\\:\x00-\x1f]/.test(remote) ||
                remote.split("/").some((part) => !part || part === "." || part === "..") ||
                seen.has(remote)
            )
                continue;
            seen.add(remote);
            const buf = Buffer.from(await pool.readFile(reply.account, remote));
            const mime = resource.mime_type ?? metadata?.mime_type ?? "video/mp4";
            const ext =
                Object.keys(MEDIA_TYPES).find((key) => MEDIA_TYPES[key] === mime) ??
                (String(mime).split("/")[1] || "mp4").replace(/[^a-z0-9]/g, "");
            const name = `${rid("vid_")}.${ext}`;
            if (persist) await writeFile(join(MEDIA_DIR, name), buf);
            entries.push({
                name,
                mime,
                buf,
                duration_ms: metadata?.duration_ms ?? null,
                byte_len: buf.length,
                width: metadata?.width ?? null,
                height: metadata?.height ?? null,
            });
            if (entries.length >= limit) return entries;
        }
    }
    return entries;
}

export async function chatReplyImages(req, reply) {
    return (await saveReplyImages(reply)).map(({ name }) => ({
        type: "image_url",
        image_url: { url: mediaUrl(req, name) },
    }));
}
