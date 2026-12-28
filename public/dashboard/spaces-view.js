import { state } from "./state.js";
import { api, apiBlob } from "./api.js";
import {
    $,
    node,
    showError,
    hideError,
    toast,
    rememberButton,
    setButtonBusy,
} from "./ui.js";

let generation = null;
let speechUrl = null;

function updatePlayground() {
    const type = $("playground-kind").value;
    const speech = type === "speech";
    const edit = type === "edit";
    $("playground-duration").hidden = type !== "video";
    $("playground-ratio").hidden = speech;
    $("playground-voice-field").hidden = !speech;
    $("playground-image-field").hidden = !edit;
    $("playground-image").required = edit;
    $("playground-prompt-label").textContent = speech ? "Text to speak" : edit ? "Edit instructions" : "Prompt";
    $("playground-prompt").placeholder = speech ? "Hello from Muse Gateway."
        : edit ? "Replace the background with a sunset." : "A paper lighthouse on a foggy coast";
    $("playground-run").disabled = Boolean(generation);
    $("playground-run").textContent = generation ? (edit ? "Editing…" : "Generating…")
        : edit ? "Edit image" : `Generate ${type}`;
    $("playground-cancel").hidden = !generation;
}

function readImage(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(Error("Could not read the reference image."));
        reader.readAsDataURL(file);
    });
}

function clearMedia() {
    const result = $("playground-result");
    result.replaceChildren();
    result.hidden = true;
    if (speechUrl) URL.revokeObjectURL(speechUrl);
    speechUrl = null;
}

function showSpeech(blob) {
    if (!blob.size || !blob.type.startsWith("audio/")) throw Error("Muse did not return audio.");
    speechUrl = URL.createObjectURL(blob);
    const player = node("audio");
    player.controls = true;
    player.preload = "metadata";
    player.src = speechUrl;
    player.addEventListener("error", () => {
        if (player.isConnected) showError($("playground-error"), "Could not play the generated audio.");
    }, { once: true });
    const download = node("a", "btn secondary small-btn", "Download MP3");
    download.href = speechUrl;
    download.download = "muse-speech.mp3";
    const item = node("div", "playground-item");
    item.append(player, download);
    const result = $("playground-result");
    result.append(item);
    result.hidden = false;
}

function showMedia(type, entries) {
    const result = $("playground-result");
    const images = /^\/v1\/media\/img_[a-f0-9]{24}\.(?:png|webp|jpg|jpeg|gif|svg)$/i;
    const videos = /^\/v1\/media\/vid_[a-f0-9]{24}\.(?:mp4|webm)$/i;
    const video = type === "video";
    for (const entry of entries ?? []) {
        if (typeof entry?.url !== "string") continue;
        const url = URL.parse(entry.url, window.location.origin);
        if (!url || !(video ? videos : images).test(url.pathname)) continue;
        const preview = node(video ? "video" : "img");
        if (video) {
            preview.controls = true;
            preview.playsInline = true;
            preview.preload = "metadata";
        } else preview.alt = "Generated image";
        preview.src = url.pathname;
        preview.addEventListener("error", () => {
            showError($("playground-error"), `Could not load the generated ${type}.`);
        }, { once: true });
        const download = node("a", "btn secondary small-btn", `Download ${type}`);
        download.href = url.pathname;
        download.download = "";
        const item = node("div", "playground-item");
        item.append(preview, download);
        result.append(item);
    }
    if (!result.childElementCount) throw Error("Muse did not return a playable media result.");
    result.hidden = false;
}

async function generateMedia(event) {
    event.preventDefault();
    if (generation) return;
    const type = $("playground-kind").value;
    const speech = type === "speech";
    const edit = type === "edit";
    const prompt = $("playground-prompt").value.trim();
    if (!prompt) return showError($("playground-error"), speech ? "Enter text to speak." : "Enter a prompt.");
    const file = edit ? $("playground-image").files[0] : null;
    if (edit && (!file || !file.size || !["image/png", "image/jpeg", "image/webp"].includes(file.type)))
        return showError($("playground-error"), "Choose a PNG, JPEG, or WebP reference image.");
    if (file?.size > 5 * 1024 * 1024)
        return showError($("playground-error"), "The reference image must be 5 MiB or smaller.");
    const size = $("playground-size").value || undefined;
    const seconds = type === "video" ? $("playground-seconds").value || undefined : undefined;
    const controller = new AbortController();
    generation = controller;
    clearMedia();
    hideError($("playground-error"));
    const status = $("playground-status");
    status.textContent = type === "video"
        ? "Muse is generating the video. This may take a few minutes."
        : edit ? "Muse is editing the image." : `Muse is generating ${speech ? "speech" : "the image"}.`;
    status.hidden = false;
    updatePlayground();
    try {
        const voice = speech ? $("playground-voice").value.trim() || undefined : undefined;
        const image = file ? await readImage(file) : undefined;
        if (generation !== controller || controller.signal.aborted) return;
        const load = speech ? apiBlob : api;
        const reply = await load(`/admin/spaces/playground/${type}`, {
            method: "POST",
            body: speech ? { input: prompt, voice } : { prompt, size, seconds, image },
            signal: controller.signal,
        });
        if (generation !== controller || controller.signal.aborted) return;
        if (speech) showSpeech(reply);
        else showMedia(edit ? "image" : type, reply?.data);
    } catch (error) {
        if (generation === controller && !controller.signal.aborted && error.status !== 401)
            showError($("playground-error"), error.message);
    } finally {
        if (generation === controller) {
            generation = null;
            status.hidden = !controller.signal.aborted;
            if (controller.signal.aborted) status.textContent = "Request canceled.";
            updatePlayground();
        }
    }
}

function fillAccounts() {
    const select = $("spaces-account");
    const accounts = state.accounts.filter((account) => account.enabled);
    const previous = select.value;
    const options = [new Option("Default account", "")];
    for (const account of accounts) {
        const option = new Option(account.label, account.id);
        options.push(option);
    }
    select.replaceChildren(...options);
    select.value = options.some((option) => option.value === previous)
        ? previous
        : "";
}

function showOutput(value) {
    const output = $("spaces-output");
    output.textContent = typeof value === "string"
        ? value
        : JSON.stringify(value, null, 2);
    output.hidden = false;
}

function unwrapRawJson(result) {
    const response = result?.response;
    const data = response?.data;
    if (!data || typeof data.rawJson !== "string") return result;
    try {
        return {
            ...result,
            response: {
                ...response,
                data: { ...data, rawJson: JSON.parse(data.rawJson) },
            },
        };
    } catch {
        return result;
    }
}

function parseArgs() {
    const raw = $("spaces-args").value.trim() || "{}";
    let args;
    try {
        args = JSON.parse(raw);
    } catch (error) {
        throw Error("Arguments must be valid JSON: " + error.message);
    }
    if (!args || typeof args !== "object" || Array.isArray(args))
        throw Error("Arguments must be a JSON object");
    return args;
}

async function runAction(event) {
    event.preventDefault();
    hideError($("spaces-error"));
    const slug = $("spaces-slug").value.trim();
    const action = $("spaces-action").value.trim();
    if (!slug || !action) {
        showError($("spaces-error"), "Space slug and action are required.");
        return;
    }
    let args;
    try {
        args = parseArgs();
    } catch (error) {
        showError($("spaces-error"), error.message);
        return;
    }
    const btn = $("spaces-run");
    rememberButton(btn);
    setButtonBusy(btn, true, "Running...");
    try {
        const account = $("spaces-account").value || undefined;
        const result = await api("/admin/spaces/actions", {
            method: "POST",
            body: { slug, action, args, ...(account ? { account } : {}) },
        });
        showOutput(unwrapRawJson(result));
        toast("Space action completed", "success");
    } catch (error) {
        if (error.status !== 401) {
            showError($("spaces-error"), error.message);
            showOutput(error.data ?? { error: error.message });
        }
    } finally {
        setButtonBusy(btn, false);
    }
}

async function loadLedger() {
    hideError($("spaces-error"));
    const btn = $("spaces-ledger");
    rememberButton(btn);
    setButtonBusy(btn, true, "Loading...");
    try {
        const query = new URLSearchParams({ limit: "50" });
        const slug = $("spaces-slug").value.trim();
        const account = $("spaces-account").value;
        if (slug) query.set("slug", slug);
        if (account) query.set("account", account);
        const result = await api("/admin/spaces/actions?" + query);
        showOutput(result.invocations ?? []);
    } catch (error) {
        if (error.status !== 401) showError($("spaces-error"), error.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

export function initSpaces() {
    $("playground-kind").addEventListener("change", updatePlayground);
    $("playground-form").addEventListener("submit", generateMedia);
    $("playground-cancel").addEventListener("click", () => generation?.abort());
    $("spaces-form").addEventListener("submit", runAction);
    $("spaces-ledger").addEventListener("click", loadLedger);
}

export function renderSpaces() {
    fillAccounts();
    const config = state.status?.spaces?.web_search;
    if (config?.configured) {
        if (!$("spaces-slug").value) $("spaces-slug").value = config.space ?? "";
        if (!$("spaces-action").value) $("spaces-action").value = config.action ?? "";
    }
}

export function resetSpaces() {
    if (!$("spaces-account")) return;
    generation?.abort();
    generation = null;
    $("playground-form").reset();
    clearMedia();
    $("playground-status").hidden = true;
    hideError($("playground-error"));
    updatePlayground();
    $("spaces-account").replaceChildren();
    $("spaces-slug").value = "";
    $("spaces-action").value = "";
    $("spaces-args").value = '{"query":"Meta Muse"}';
    $("spaces-output").hidden = true;
    $("spaces-output").textContent = "";
    hideError($("spaces-error"));
}
