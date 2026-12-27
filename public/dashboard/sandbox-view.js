import { state } from "./state.js";
import { api, apiBlob } from "./api.js";
import { $, node, fmtFull, showError, hideError, showDialog, hideDialog, toast, rememberButton, setButtonBusy } from "./ui.js";

const ROOT = "workspace";
const sizeFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
let path = ROOT;
let entries = [];
let listRequest;
let previewRequest;
let searchRequest;

function formatSize(bytes) {
    if (bytes == null) return "-";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return sizeFormat.format(bytes / 1024) + " KiB";
    return sizeFormat.format(bytes / (1024 * 1024)) + " MiB";
}

function button(text, action, className = "btn ghost small-btn") {
    const el = node("button", className, text);
    el.type = "button";
    el.addEventListener("click", action);
    return el;
}

function endpoint(kind, target) {
    const query = new URLSearchParams({
        account_id: $("sandbox-account").value,
        path: target,
    });
    return "/admin/sandbox/" + kind + "?" + query;
}

function renderPath() {
    const parts = path.split("/");
    const controls = parts.map((name, index) => {
        if (index === parts.length - 1) {
            const current = node("span", "sandbox-current", name);
            current.setAttribute("aria-current", "location");
            return current;
        }
        return button(name, () => loadFolder(parts.slice(0, index + 1).join("/")));
    });
    $("sandbox-path").replaceChildren(...controls);
    $("sandbox-reload").disabled = !$("sandbox-account").value;
}

function renderEntries() {
    const query = $("sandbox-filter").value.trim().toLowerCase();
    const matches = entries.filter((entry) => entry.name.toLowerCase().includes(query));
    const rows = matches.map((entry) => {
        const directory = entry.type === "directory";
        const icon = node("span", "sandbox-icon", directory ? "\u25b8" : "\u2022");
        icon.setAttribute("aria-hidden", "true");
        const name = node("span", "sandbox-name");
        const target = path + "/" + entry.name;
        const label = directory
            ? button(entry.name, () => loadFolder(target), "sandbox-link")
            : node("span", "", entry.name);
        name.append(icon, label);
        const meta = node("span", "sandbox-meta");
        if (directory) meta.textContent = "Folder";
        else {
            const modified = entry.modified_at == null ? "" : fmtFull(entry.modified_at);
            meta.textContent = [formatSize(entry.size), modified].filter(Boolean).join(" \u00b7 ");
        }
        const row = node("li", "sandbox-row");
        row.append(name, meta);
        const actions = node("div", "sandbox-actions");
        if (entry.previewable) {
            const open = button("Preview", () => loadPreview(target));
            open.setAttribute("aria-label", "Preview " + entry.name);
            actions.append(open);
        }
        if (entry.downloadable) {
            const save = button("Download", () => saveFile(target, entry.name, save));
            save.setAttribute("aria-label", "Download " + entry.name);
            actions.append(save);
        }
        const copy = button("Copy path", () => copyPath(target));
        copy.setAttribute("aria-label", "Copy path " + entry.name);
        actions.append(copy);
        row.append(actions);
        return row;
    });
    $("sandbox-entries").replaceChildren(...rows);
    $("sandbox-status").textContent = query
        ? matches.length + " of " + entries.length + " items"
        : entries.length ? entries.length + (entries.length === 1 ? " item" : " items") : "This folder is empty.";
}

async function loadFolder(target) {
    listRequest?.abort();
    closePreview();
    clearSearch();
    path = target;
    entries = [];
    const status = $("sandbox-status");
    const filter = $("sandbox-filter");
    if (target !== $("sandbox-entries").dataset.path)
        filter.value = "";
    $("sandbox-entries").dataset.path = target;
    filter.disabled = true;
    $("sandbox-entries").replaceChildren();
    hideError($("sandbox-error"));
    renderPath();
    if (!$("sandbox-account").value) {
        status.textContent = "Enable a Muse account to browse its sandbox.";
        return;
    }
    const request = new AbortController();
    listRequest = request;
    status.textContent = "Loading folder...";
    try {
        const result = await api(endpoint("entries", target), { signal: request.signal });
        if (request.signal.aborted) return;
        entries = result.entries.sort((a, b) =>
            Number(b.type === "directory") - Number(a.type === "directory") ||
            a.name.localeCompare(b.name, undefined, { numeric: true }),
        );
        filter.disabled = !entries.length;
        renderEntries();
    } catch (error) {
        if (request.signal.aborted || error.status === 401) return;
        status.textContent = "";
        showError($("sandbox-error"), error.message);
    }
}

async function copyPath(target) {
    try {
        if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable");
        await navigator.clipboard.writeText(target);
        toast("Path copied");
    } catch (error) {
        toast("Could not copy path: " + (error.message || "unknown error"), "error");
    }
}

function clearSearch() {
    searchRequest?.abort();
    searchRequest = undefined;
    $("sandbox-search-query").value = "";
    $("sandbox-search-panel").hidden = true;
    $("sandbox-search-results").replaceChildren();
    $("sandbox-search-status").textContent = "";
    $("sandbox-search-clear").hidden = true;
    hideError($("sandbox-search-error"));
}

function renderSearchResults(data) {
    const rows = (data.results ?? []).map((result) => {
        const row = node("li", "sandbox-search-row");
        const head = node("div", "sandbox-search-head");
        const openPath = button(result.path, () => loadPreview(result.path), "sandbox-link");
        const location = node("span", "sandbox-search-location", `line ${result.line}, col ${result.column}`);
        head.append(openPath, location);
        const snippet = node("pre", "sandbox-search-snippet", result.text || "");
        const actions = node("div", "sandbox-actions");
        const preview = button("Preview", () => loadPreview(result.path));
        const copy = button("Copy path", () => copyPath(result.path));
        actions.append(preview, copy);
        row.append(head, snippet, actions);
        return row;
    });
    $("sandbox-search-results").replaceChildren(...rows);
    const count = data.results?.length ?? 0;
    $("sandbox-search-status").textContent = count
        ? `${count} result(s) in ${data.scanned_files} file(s)${data.truncated ? " (truncated)" : ""}`
        : `No matches in ${data.scanned_files} file(s).`;
}

async function runSearch(event) {
    event.preventDefault();
    hideError($("sandbox-search-error"));
    const query = $("sandbox-search-query").value.trim();
    const account = $("sandbox-account").value;
    if (!account) {
        showError($("sandbox-search-error"), "Enable a Muse account to search its sandbox.");
        return;
    }
    if (!query) {
        showError($("sandbox-search-error"), "Enter text to search for.");
        return;
    }
    searchRequest?.abort();
    const request = new AbortController();
    searchRequest = request;
    const btn = $("sandbox-search-submit");
    rememberButton(btn);
    setButtonBusy(btn, true, "Searching...");
    $("sandbox-search-panel").hidden = false;
    $("sandbox-search-clear").hidden = false;
    $("sandbox-search-results").replaceChildren();
    $("sandbox-search-status").textContent = "Searching folder...";
    try {
        const params = new URLSearchParams({
            account_id: account,
            path,
            query,
            max_results: "50",
        });
        const data = await api("/admin/sandbox/search?" + params, { signal: request.signal });
        if (request.signal.aborted) return;
        renderSearchResults(data);
    } catch (error) {
        if (request.signal.aborted || error.status === 401) return;
        $("sandbox-search-status").textContent = "";
        showError($("sandbox-search-error"), error.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

async function saveFile(target, name, control) {
    const signal = listRequest?.signal;
    control.disabled = true;
    control.textContent = "Downloading...";
    try {
        const blob = await apiBlob(endpoint("download", target), { signal });
        if (signal?.aborted) return;
        const url = URL.createObjectURL(blob);
        const link = node("a");
        link.href = url;
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
        if (!signal?.aborted && error.status !== 401) toast(error.message, "error");
    } finally {
        control.textContent = "Download";
        control.disabled = false;
    }
}

function clearPreview() {
    previewRequest?.abort();
    $("sandbox-preview-text").textContent = "";
    $("sandbox-preview-meta").textContent = "";
    hideError($("sandbox-preview-error"));
}

function closePreview() {
    clearPreview();
    if ($("sandbox-preview-dialog").open) hideDialog($("sandbox-preview-dialog"));
}

async function loadPreview(target) {
    clearPreview();
    const dialog = $("sandbox-preview-dialog");
    const content = $("sandbox-preview-text");
    const meta = $("sandbox-preview-meta");
    const request = new AbortController();
    previewRequest = request;
    $("sandbox-preview-title").textContent = target.split("/").at(-1);
    meta.textContent = "Loading preview...";
    content.hidden = true;
    showDialog(dialog);
    try {
        const result = await api(endpoint("preview", target), { signal: request.signal });
        if (request.signal.aborted || !dialog.open) return;
        const modified = result.modified_at == null ? "" : fmtFull(result.modified_at);
        meta.textContent = [formatSize(result.size), modified].filter(Boolean).join(" \u00b7 ");
        content.textContent = result.text || "(Empty file)";
        content.hidden = false;
        content.scrollTop = 0;
        content.scrollLeft = 0;
    } catch (error) {
        if (request.signal.aborted || error.status === 401 || !dialog.open) return;
        meta.textContent = "";
        showError($("sandbox-preview-error"), error.message);
    }
}

export function renderSandbox() {
    const select = $("sandbox-account");
    const accounts = state.accounts.filter((account) => account.enabled);
    const previous = select.value;
    const selection = accounts.find((account) => account.id === previous) ?? accounts[0];
    const options = accounts.map((account) => {
        const option = node("option", "", account.label);
        option.value = account.id;
        return option;
    });
    if (!options.length) options.push(new Option("No enabled accounts", ""));
    if (select.options.length !== options.length ||
        options.some((option, index) => option.value !== select.options[index].value ||
            option.text !== select.options[index].text)) {
        select.replaceChildren(...options);
    }
    select.disabled = !selection;
    select.value = selection?.id ?? "";
    $("sandbox-search-query").disabled = !selection;
    $("sandbox-search-submit").disabled = !selection;
    if (select.value !== previous || !listRequest) {
        $("sandbox-filter").value = "";
        loadFolder(ROOT);
    }
}

export function resetSandbox() {
    listRequest?.abort();
    listRequest = undefined;
    clearSearch();
    closePreview();
    path = ROOT;
    entries = [];
    $("sandbox-account").replaceChildren();
    $("sandbox-filter").value = "";
    $("sandbox-entries").replaceChildren();
    $("sandbox-path").replaceChildren();
    $("sandbox-status").textContent = "";
    $("sandbox-preview-title").textContent = "";
    hideError($("sandbox-error"));
}

export function initSandbox() {
    $("sandbox-account").addEventListener("change", () => {
        $("sandbox-filter").value = "";
        loadFolder(ROOT);
    });
    $("sandbox-reload").addEventListener("click", () => loadFolder(path));
    $("sandbox-filter").addEventListener("input", renderEntries);
    $("sandbox-search-form").addEventListener("submit", runSearch);
    $("sandbox-search-clear").addEventListener("click", clearSearch);
    $("sandbox-preview-close").addEventListener("click", closePreview);
    $("sandbox-preview-dialog").addEventListener("close", () => {
        if (!$("sandbox-preview-dialog").open) clearPreview();
    });
}
