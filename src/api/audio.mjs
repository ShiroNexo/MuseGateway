import { pool } from "../accounts/service.mjs";
import { httpError, sendError } from "./http.mjs";

export const OPENAI_VOICE_MAP = {
    alloy: "avocado_v2:MAI_01",
    ash: "avocado_v2:MAI_03",
    ballad: "avocado_v2:okeyo",
    coral: "avocado_v2:MAI_01",
    echo: "avocado_v2:MAI_03",
    fable: "avocado_v2:bud",
    onyx: "avocado_v2:magnus",
    nova: "avocado_v2:isabella",
    sage: "avocado_v2:MAI_01",
    shimmer: "avocado_v2:paloma",
    verse: "avocado_v2:MAI_03",
};
const VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,266}$/;
const MAX_INPUT = 4096;

function decodeBody(body) {
    if (body == null) return "";
    if (typeof body === "string") return body;
    if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
    return JSON.stringify(body);
}

function headerValue(headers, name) {
    const key = name.toLowerCase();
    const row = Array.isArray(headers)
        ? headers.find((entry) => String(entry?.key ?? "").toLowerCase() === key)
        : null;
    return row?.value ?? null;
}

function upstreamError(result) {
    const text = decodeBody(result.body);
    try {
        const parsed = JSON.parse(text);
        if (parsed?.error && typeof parsed.error === "object") return parsed.error;
        if (typeof parsed?.error === "string")
            return { code: null, message: parsed.error };
    } catch {}
    return { code: null, message: text.slice(0, 300) || `HTTP ${result.status}` };
}

async function requestOn(account, { method, path, body, timeoutMs = 60000 }) {
    return account.exclusive(async () => {
        const client = await account.connect();
        return client.request({
            method,
            path,
            headers:
                body === undefined
                    ? {}
                    : { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
            timeoutMs,
        });
    });
}

function pickAccount(accountKey) {
    if (typeof accountKey === "string" && accountKey.trim()) {
        const key = accountKey.trim();
        const found = pool.accounts.find(
            (account) =>
                account.enabled && (account.id === key || account.label === key),
        );
        if (!found)
            throw httpError(404, "Audio account was not found", "account_not_found");
        return found;
    }
    const picked = pool.pick(new Set());
    if (!picked)
        throw httpError(503, "no enabled Muse account configured", "no_account");
    return picked;
}

export function wrapPcmWav(
    pcm,
    { sampleRate = 24000, channels = 1, bits = 16 } = {},
) {
    const data = Buffer.from(pcm);
    const out = Buffer.alloc(44 + data.length);
    out.write("RIFF", 0, "ascii");
    out.writeUInt32LE(36 + data.length, 4);
    out.write("WAVE", 8, "ascii");
    out.write("fmt ", 12, "ascii");
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);
    out.writeUInt16LE(channels, 22);
    out.writeUInt32LE(sampleRate, 24);
    out.writeUInt32LE((sampleRate * channels * bits) / 8, 28);
    out.writeUInt16LE((channels * bits) / 8, 32);
    out.writeUInt16LE(bits, 34);
    out.write("data", 36, "ascii");
    out.writeUInt32LE(data.length, 40);
    data.copy(out, 44);
    return out;
}

export function parsePcmContentType(value) {
    const text = String(value ?? "");
    const rate = /rate=(\d+)/i.exec(text);
    const channels = /channels=(\d+)/i.exec(text);
    return {
        sampleRate: rate ? Number(rate[1]) : 24000,
        channels: channels ? Number(channels[1]) : 1,
        bits: 16,
    };
}

async function listVoicesFor(account) {
    const result = await requestOn(account, {
        method: "GET",
        path: "/voice/available-voices",
        timeoutMs: 30000,
    });
    if (result.status < 200 || result.status >= 300) {
        const error = upstreamError(result);
        throw httpError(
            result.status >= 400 && result.status < 500 ? 400 : 502,
            `Could not list Muse voices: ${error.message}`,
            error.code ?? "tts_voices_failed",
        );
    }
    let parsed;
    try {
        parsed = JSON.parse(decodeBody(result.body));
    } catch {
        throw httpError(502, "Muse returned an invalid voice list", "tts_voices_invalid");
    }
    return Array.isArray(parsed?.result?.voices) ? parsed.result.voices : [];
}

async function resolveVoiceId(account, voice) {
    if (voice == null || String(voice).trim() === "") return null;
    const name = String(voice).trim();
    if (name.length > 267)
        throw httpError(400, "voice is too long", "invalid_voice");
    if (["default", "active"].includes(name.toLowerCase())) return null;
    const alias = OPENAI_VOICE_MAP[name.toLowerCase()];
    if (alias) return alias;
    if (name.includes(":") && VOICE_ID_RE.test(name)) return name;
    const voices = await listVoicesFor(account);
    const found = voices.find(
        (entry) =>
            String(entry.id) === name ||
            String(entry.name).toLowerCase() === name.toLowerCase(),
    );
    if (found) return String(found.id);
    throw httpError(
        400,
        `Unknown voice "${name}". Use GET /v1/audio/voices for available voices and IDs.`,
        "unsupported_voice",
    );
}

const FORMATS = {
    mp3: { upstream: "mp3", mime: "audio/mpeg" },
    pcm: { upstream: "pcm16", mime: null },
    pcm16: { upstream: "pcm16", mime: null },
    wav: { upstream: "pcm16", mime: "audio/wav" },
};

export async function synthesizeSpeech(
    account,
    { input, voice, responseFormat = "mp3" } = {},
) {
    const text = typeof input === "string" ? input.trim() : "";
    if (!text)
        throw httpError(400, "input must be a non-empty string", "invalid_input");
    if (text.length > MAX_INPUT)
        throw httpError(
            400,
            `input must be at most ${MAX_INPUT} characters`,
            "invalid_input",
        );
    const formatKey = String(responseFormat || "mp3").trim().toLowerCase();
    const format = FORMATS[formatKey];
    if (!format)
        throw httpError(
            400,
            "response_format must be one of mp3, pcm, or wav for Muse TTS",
            "unsupported_response_format",
        );
    const voiceId = await resolveVoiceId(account, voice);
    const payload = { text, format: format.upstream };
    if (voiceId) payload.voice_id = voiceId;
    const result = await requestOn(account, {
        method: "POST",
        path: "/voice/speak",
        body: payload,
        timeoutMs: 60000,
    });
    if (result.status < 200 || result.status >= 300) {
        const error = upstreamError(result);
        throw httpError(
            result.status >= 400 && result.status < 500 ? 400 : 502,
            `Muse TTS failed: ${error.message}`,
            error.code ?? "tts_failed",
        );
    }
    const audio = Buffer.from(result.body ?? []);
    if (!audio.length)
        throw httpError(502, "Muse TTS returned empty audio", "tts_empty");
    const contentType = headerValue(result.headers, "content-type");
    if (formatKey === "mp3") {
        return {
            buf: audio,
            mime: contentType?.startsWith("audio/") ? contentType : "audio/mpeg",
            format: "mp3",
        };
    }
    if (formatKey === "pcm" || formatKey === "pcm16") {
        return {
            buf: audio,
            mime: contentType || "audio/L16;rate=24000;channels=1",
            format: "pcm",
        };
    }
    const pcm = parsePcmContentType(contentType);
    return {
        buf: wrapPcmWav(audio, pcm),
        mime: "audio/wav",
        format: "wav",
    };
}

export async function handleAudioVoices(req, res, url) {
    try {
        const account = pickAccount(url.searchParams.get("account"));
        const voices = await listVoicesFor(account);
        let active = null;
        try {
            const result = await requestOn(account, {
                method: "GET",
                path: "/voice/active-voice",
                timeoutMs: 30000,
            });
            if (result.status >= 200 && result.status < 300) {
                const parsed = JSON.parse(decodeBody(result.body));
                active = parsed?.result ?? null;
            }
        } catch {}
        return res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
        }).end(
            JSON.stringify({
                object: "list",
                account: account.label,
                active_voice: active,
                aliases: OPENAI_VOICE_MAP,
                data: voices.map((entry) => ({
                    id: entry.id,
                    name: entry.name,
                    description: entry.description ?? null,
                    gender: entry.gender ?? null,
                    accent: entry.accent ?? null,
                    tone: entry.tone ?? null,
                    source: entry.source ?? null,
                    selected: Boolean(entry.is_selected),
                })),
            }),
        );
    } catch (error) {
        return sendError(
            res,
            error.status ?? 502,
            error.message ?? "Could not list voices",
            error.code ?? "tts_voices_failed",
        );
    }
}

export async function handleAudioSpeech(req, res, body) {
    try {
        const account = pickAccount(body?.account);
        if (
            body?.speed !== undefined &&
            body.speed !== 1 &&
            body.speed !== "1"
        )
            throw httpError(
                400,
                "speed is not supported by Muse TTS; omit it or use 1",
                "unsupported_parameter",
            );
        const audio = await synthesizeSpeech(account, {
            input: body?.input,
            voice: body?.voice,
            responseFormat: body?.response_format ?? "mp3",
        });
        res.writeHead(200, {
            "Content-Type": audio.mime,
            "Content-Length": audio.buf.length,
            "Cache-Control": "no-store",
            "Content-Disposition": `inline; filename="speech.${audio.format}"`,
        });
        return res.end(audio.buf);
    } catch (error) {
        return sendError(
            res,
            error.status ?? 502,
            error.message ?? "Could not synthesize speech",
            error.code ?? "tts_failed",
        );
    }
}
