import assert from "node:assert/strict";
import {
    buildVideoPrompt,
    extractVideoFromHistory,
} from "../../src/api/video-routes.mjs";

assert.equal(
    buildVideoPrompt({ prompt: "cat backflip", seconds: 3, size: "16:9" }),
    "Generate a video: cat backflip. Duration: 3 seconds. Target size/aspect ratio: 16:9.",
);
assert.equal(
    buildVideoPrompt({ prompt: "cat backflip" }),
    "Generate a video: cat backflip.",
);

const found = extractVideoFromHistory({
    result: {
        chat_events: [
            {
                event_name: "message.assistant",
                role: "assistant",
                display_text: "Siap, aku buat sekarang.",
                payload: { role: "assistant", content: "Siap, aku buat sekarang." },
            },
            {
                event_name: "delta.presentation",
                payload: {
                    kind: "video",
                    display_text: "Cat backflip",
                    data: {
                        videos: [
                            {
                                path: "sandbox://workspace/video-projects/x/cat.mp4",
                                mime: "video/mp4",
                                duration_ms: 3000,
                                byte_len: 12345,
                                missing: false,
                            },
                        ],
                    },
                },
            },
            {
                event_name: "message.assistant",
                role: "assistant",
                display_text: "Jadi nih videonya.",
                payload: { role: "assistant", content: "Jadi nih videonya." },
            },
        ],
    },
});
assert.equal(found.lastText, "Jadi nih videonya.");
assert.equal(found.resource.kind, "video");
assert.equal(found.resource.mime_type, "video/mp4");
const meta = JSON.parse(found.resource.metadata);
assert.equal(meta.path, "workspace/video-projects/x/cat.mp4");
assert.equal(meta.duration_ms, 3000);
assert.equal(meta.byte_len, 12345);

const none = extractVideoFromHistory({
    result: {
        chat_events: [
            {
                event_name: "message.assistant",
                payload: {
                    role: "assistant",
                    content: "Maaf, video belum tersedia di wilayahmu.",
                },
            },
            {
                event_name: "delta.presentation",
                payload: {
                    kind: "image",
                    data: { images: [{ path: "sandbox://workspace/x.png" }] },
                },
            },
        ],
    },
});
assert.equal(none.resource, null);
assert.match(none.lastText, /belum tersedia/);
console.log("Video route checks passed.");
