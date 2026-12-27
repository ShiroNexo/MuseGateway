import { state } from "./state.js";
import { api } from "./api.js";
import {
    $,
    node,
    showError,
    hideError,
    toast,
    rememberButton,
    setButtonBusy,
} from "./ui.js";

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
    $("spaces-account").replaceChildren();
    $("spaces-slug").value = "";
    $("spaces-action").value = "";
    $("spaces-args").value = '{"query":"Meta Muse"}';
    $("spaces-output").hidden = true;
    $("spaces-output").textContent = "";
    hideError($("spaces-error"));
}
