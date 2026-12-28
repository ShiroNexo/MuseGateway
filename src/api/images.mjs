import sharp from "sharp";
import { httpError } from "./http.mjs";

export const IMAGE_RESOLUTIONS = {
    "1K": 1280,
    "1.5K": 1920,
    "2K": 2560,
    "4K": 3840,
};

export async function imageEditReference(value) {
    const maxBytes = 5 * 1024 * 1024;
    const match = typeof value === "string" && /^data:image\/(png|jpeg|webp);base64,/.exec(value);
    if (!match) throw httpError(400, "Upload a PNG, JPEG, or WebP image");
    const encoded = value.slice(match[0].length);
    if (encoded.length > 4 * Math.ceil(maxBytes / 3))
        throw httpError(413, "The reference image must be 5 MiB or smaller");
    const buffer = Buffer.from(encoded, "base64");
    if (buffer.length > maxBytes)
        throw httpError(413, "The reference image must be 5 MiB or smaller");
    if (!buffer.length || buffer.toString("base64") !== encoded)
        throw httpError(400, "The reference image is invalid");
    const format = match[1];
    const metadata = await sharp(buffer, { limitInputPixels: 40_000_000 }).metadata().catch(() => null);
    if (!metadata || metadata.format !== format || (metadata.pages ?? 1) > 1 ||
        !(metadata.width > 0 && metadata.height > 0 && metadata.width * metadata.height <= 40_000_000))
        throw httpError(400, "Upload a still PNG, JPEG, or WebP image up to 40 megapixels");
    return {
        type: "image",
        mime_type: `image/${format}`,
        data_base64: encoded,
        filename: `reference.${format === "jpeg" ? "jpg" : format}`,
    };
}

export function parseResolution(value) {
    if (value === undefined || value === null || String(value).trim() === "")
        return undefined;
    const key = String(value).trim().toUpperCase();
    if (!Object.hasOwn(IMAGE_RESOLUTIONS, key))
        throw Object.assign(
            Error("resolution must be one of 1K, 1.5K, 2K, 4K"),
            { status: 400 },
        );
    return key;
}

function parseAspect(value) {
    if (value === undefined || value === null || String(value).trim() === "")
        return { w: 1, h: 1 };
    const m = /^(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)$/i.exec(
        String(value).trim(),
    );
    if (!m)
        throw Object.assign(Error("size must be an aspect ratio like 16:9"), {
            status: 400,
        });
    const w = Number(m[1]),
        h = Number(m[2]);
    if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0))
        throw Object.assign(Error("size must be an aspect ratio like 16:9"), {
            status: 400,
        });
    return { w, h };
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// Resolution = target long edge (1K=1280, 1.5K=1920, 2K=2560, 4K=3840); aspect ratio derived from size.
export function targetDimensions(size, resolution) {
    const { w, h } = parseAspect(size);
    const long = IMAGE_RESOLUTIONS[resolution];
    if (!long)
        throw Object.assign(Error("invalid resolution"), { status: 400 });
    if (w >= h) return { width: even(long), height: even(long * (h / w)) };
    return { width: even(long * (w / h)), height: even(long) };
}

// Fit-crop (cover, center) + Lanczos resize, preserving alpha when the source has it; output PNG.
export async function resizeImageResult(buf, width, height) {
    const meta = await sharp(buf).metadata();
    let pipeline = sharp(buf).rotate().resize(width, height, {
        fit: "cover",
        position: "centre",
        kernel: "lanczos3",
    });
    pipeline = meta.hasAlpha ? pipeline.ensureAlpha() : pipeline.removeAlpha();
    const data = await pipeline.png({ compressionLevel: 9 }).toBuffer();
    return { buf: data, mime: "image/png", width, height };
}
