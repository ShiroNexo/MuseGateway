import assert from "node:assert/strict";
import sharp from "sharp";
import {
    parseResolution,
    resizeImageResult,
    targetDimensions,
} from "../../src/api/images.mjs";

assert.deepEqual(targetDimensions("16:9", "2K"), { width: 2560, height: 1440 });
assert.deepEqual(targetDimensions("9:16", "2K"), { width: 1440, height: 2560 });
assert.deepEqual(targetDimensions("1:1", "2K"), { width: 2560, height: 2560 });
assert.deepEqual(targetDimensions("4:3", "2K"), { width: 2560, height: 1920 });
assert.deepEqual(targetDimensions("3:4", "2K"), { width: 1920, height: 2560 });
assert.deepEqual(targetDimensions("16:9", "1K"), { width: 1280, height: 720 });
assert.deepEqual(targetDimensions("16:9", "1.5K"), {
    width: 1920,
    height: 1080,
});
assert.deepEqual(targetDimensions("16:9", "4K"), { width: 3840, height: 2160 });
assert.equal(parseResolution("2k"), "2K");
assert.equal(parseResolution(undefined), undefined);
assert.throws(
    () => parseResolution("8K"),
    (e) => e.status === 400,
);
assert.throws(
    () => targetDimensions("wide", "2K"),
    (e) => e.status === 400,
);

assert.throws(() => targetDimensions("9".repeat(400) + ":1", "2K"), { status: 400 });
assert.deepEqual(targetDimensions("9".repeat(307) + ":" + "9".repeat(307), "1K"),
    { width: 1280, height: 1280 });

const rawAlpha = Buffer.alloc(60 * 60 * 4);
for (let i = 0; i < rawAlpha.length; i += 4) {
    rawAlpha[i] = 255;
    rawAlpha[i + 3] = 128;
}
const alphaSrc = await sharp(rawAlpha, {
    raw: { width: 60, height: 60, channels: 4 },
})
    .png()
    .toBuffer();
const alphaOut = await resizeImageResult(alphaSrc, 128, 72);
const am = await sharp(alphaOut.buf).metadata();
assert.equal(am.format, "png");
assert.equal(am.width, 128);
assert.equal(am.height, 72);
assert.equal(am.hasAlpha, true);
assert.equal(alphaOut.mime, "image/png");
const alphaStats = await sharp(alphaOut.buf).stats();
assert.equal(alphaStats.isOpaque, false);
const alphaMean = alphaStats.channels[3].mean;
assert.ok(alphaMean > 100 && alphaMean < 155, `alpha mean ${alphaMean}`);

const opaqueSrc = await sharp({
    create: {
        width: 60,
        height: 60,
        channels: 3,
        background: { r: 0, g: 0, b: 255 },
    },
})
    .png()
    .toBuffer();
const opaqueOut = await resizeImageResult(opaqueSrc, 160, 90);
const om = await sharp(opaqueOut.buf).metadata();
assert.equal(om.hasAlpha, false);
assert.equal(om.width, 160);
assert.equal(om.height, 90);
console.log("resize-test ok");
