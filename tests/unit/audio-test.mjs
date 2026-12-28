import assert from "node:assert/strict";
import {
    parsePcmContentType,
    synthesizeSpeech,
    wrapPcmWav,
} from "../../src/api/audio.mjs";

const calls = [];
function fakeAccount(handler) {
    return {
        exclusive: (run) => run(),
        connect: async () => ({
            async request(options) {
                calls.push(options);
                return handler(options);
            },
        }),
    };
}

assert.deepEqual(parsePcmContentType("audio/L16;rate=16000;channels=2"), {
    sampleRate: 16000,
    channels: 2,
    bits: 16,
});
const wav = wrapPcmWav(Buffer.from([1, 2, 3, 4]), {
    sampleRate: 16000,
    channels: 2,
});
assert.equal(wav.toString("ascii", 0, 4), "RIFF");
assert.equal(wav.toString("ascii", 8, 12), "WAVE");
assert.equal(wav.readUInt32LE(24), 16000);
assert.equal(wav.readUInt16LE(22), 2);
assert.equal(wav.length, 48);

calls.length = 0;
const mp3 = await synthesizeSpeech(
    fakeAccount(() => ({
        status: 200,
        headers: [{ key: "content-type", value: "audio/mpeg" }],
        body: Buffer.from([0xff, 0xf3, 0x00, 0x01]),
    })),
    { input: "hello", voice: "alloy", responseFormat: "mp3" },
);
assert.equal(mp3.format, "mp3");
assert.equal(mp3.mime, "audio/mpeg");
assert.equal(calls.length, 1);
assert.equal(calls[0].path, "/voice/speak");
const mp3Body = JSON.parse(calls[0].body);
assert.equal(mp3Body.text, "hello");
assert.equal(mp3Body.format, "mp3");
assert.equal(mp3Body.voice_id, "avocado_v2:MAI_01");

calls.length = 0;
const wavResult = await synthesizeSpeech(
    fakeAccount(() => ({
        status: 200,
        headers: [{ key: "content-type", value: "audio/L16;rate=16000;channels=1" }],
        body: Buffer.from([4, 5, 6, 7]),
    })),
    { input: "hello", voice: "avocado_v2:vdc_31875", responseFormat: "wav" },
);
assert.equal(calls.length, 1);
assert.equal(JSON.parse(calls[0].body).voice_id, "avocado_v2:vdc_31875");
assert.equal(JSON.parse(calls[0].body).format, "pcm16");
assert.equal(wavResult.format, "wav");
assert.equal(wavResult.mime, "audio/wav");
assert.equal(wavResult.buf.readUInt32LE(24), 16000);
assert.equal(wavResult.buf.length, 48);

calls.length = 0;
let speakCalls = 0;
const pcm = await synthesizeSpeech(
    fakeAccount((options) => {
        if (options.path === "/voice/available-voices")
            return {
                status: 200,
                headers: [],
                body: Buffer.from(
                    JSON.stringify({
                        ok: true,
                        result: {
                            voices: [
                                { id: "avocado_v2:MAI_01", name: "Aria" },
                            ],
                        },
                    }),
                ),
            };
        speakCalls += 1;
        return {
            status: 200,
            headers: [{ key: "content-type", value: "audio/L16;rate=24000;channels=1" }],
            body: Buffer.from([1, 2]),
        };
    }),
    { input: "hello", voice: "Aria", responseFormat: "pcm" },
);
assert.equal(speakCalls, 1);
assert.equal(calls.length, 2);
assert.equal(calls[0].path, "/voice/available-voices");
assert.equal(JSON.parse(calls[1].body).voice_id, "avocado_v2:MAI_01");
assert.equal(JSON.parse(calls[1].body).format, "pcm16");
assert.equal(pcm.format, "pcm");

await assert.rejects(
    () =>
        synthesizeSpeech(fakeAccount(() => ({ status: 200, body: Buffer.from([1]) })), {
            input: "",
            responseFormat: "mp3",
        }),
    /input/,
);
await assert.rejects(
    () =>
        synthesizeSpeech(fakeAccount(() => ({ status: 200, body: Buffer.from([1]) })), {
            input: "hello",
            responseFormat: "opus",
        }),
    /response_format/,
);
await assert.rejects(
    () =>
        synthesizeSpeech(
            fakeAccount(() => ({
                status: 400,
                headers: [],
                body: Buffer.from(
                    JSON.stringify({
                        ok: false,
                        error: { code: "unknown_voice", message: "bad voice" },
                    }),
                ),
            })),
            { input: "hello", voice: "avocado_v2:bad", responseFormat: "mp3" },
        ),
    /bad voice/,
);
console.log("Audio/TTS checks passed.");
