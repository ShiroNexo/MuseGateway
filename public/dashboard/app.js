import { state } from "./state.js";
import {
    api,
    readStoredKey,
    storeKey,
    clearStoredKey,
    setUnauthorizedHandler,
} from "./api.js";
import {
    $,
    showError,
    hideError,
    toast,
    fmtUptime,
    rememberButton,
    setButtonBusy,
    hideDialog,
    showDialog,
} from "./ui.js";
import {
    initAccountsView,
    renderAccounts,
    onAccountsShown,
    invalidateQuota,
    resetQuotaState,
} from "./accounts-view.js";
import { initLogsView, renderLogs } from "./logs-view.js";
import { renderOverview } from "./overview-view.js";
import { overviewFromLogs } from "./overview-usage.js";
import { initSandbox, renderSandbox, resetSandbox } from "./sandbox-view.js";
import { initSpaces, renderSpaces, resetSpaces } from "./spaces-view.js";

// Draw a ribbon of curves across the login panel.
const wave = $("wave");
for (let i = 0; i <= 44; i++) {
    const path = document.createElementNS(wave.namespaceURI, "path");
    path.setAttribute("d",
        `M-10 ${54+i*2.7} C145 ${-95+i*6}, 240 ${365-i*9}, 450 ${65+i*2}`);
    wave.append(path);
}

const TAB_COPY = {
    overview: ["Gateway overview", "Monitor account connections and gateway usage."],
    accounts: ["Muse accounts", "Manage each account's connection, cookies, and quota."],
    logs: ["Request logs", "Inspect request status, latency, and errors."],
    sandbox: ["Sandbox Explorer", "Browse workspace files by Muse account."],
    spaces: ["Spaces", "Invoke Space actions and inspect the invocation ledger."],
};
const VALID_TABS = Object.keys(TAB_COPY);

function showLogin(message = "") {
    stopAutoRefresh();
    resetSandbox();
    resetSpaces();
    state.key = "";
    state.accounts = [];
    $("app-view").hidden = true;
    $("login-view").hidden = false;
    const btn = $("login-submit");
    btn.disabled = false;
    btn.textContent = "Sign in";
    if (message) showError($("login-error"), message);
    else hideError($("login-error"));
    $("login-key").focus();
}

function showApp() {
    $("login-view").hidden = true;
    $("app-view").hidden = false;
    hideError($("login-error"));
    const gateway = $("gateway-status");
    gateway.textContent = "Loading...";
    gateway.className = "gateway-status";
    startAutoRefresh();
}

function handleUnauthorized(message) {
    clearStoredKey();
    resetQuotaState();
    state.editing = null;
    for (const id of ["add-dialog", "edit-dialog", "log-detail-dialog"]) {
        const dialog = $(id);
        if (dialog?.open) hideDialog(dialog);
    }
    showLogin(message || "Your admin session expired or the key is invalid.");
}

function setGatewayStatus(ok, status) {
    const el = $("gateway-status");
    el.className = `gateway-status ${ok ? "online" : "offline"}`;
    el.textContent = ok
        ? `Online Â· uptime ${fmtUptime(status?.uptime_s)}`
        : "Gateway unreachable";
}

function startAutoRefresh() {
    stopAutoRefresh();
    state.timer = setInterval(() => {
        if (document.visibilityState !== "visible") return;
        if (document.querySelector("dialog[open]")) return;
        loadData({ quiet: true });
    }, 8000);
}

function stopAutoRefresh() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
}

function setTab(tab, { updateHash = true, skipRender = false } = {}) {
    const next = VALID_TABS.includes(tab) ? tab : "overview";
    state.activeTab = next;
    const [title, description] = TAB_COPY[next];
    $("page-title").textContent = title;
    $("page-description").textContent = description;
    for (const btn of document.querySelectorAll(".tab-btn")) {
        const active = btn.dataset.tab === next;
        btn.setAttribute("aria-selected", String(active));
        btn.tabIndex = active ? 0 : -1;
    }
    for (const t of VALID_TABS) {
        $(`view-${t}`).hidden = t !== next;
    }
    if (updateHash) {
        const target = `#${next}`;
        if (location.hash !== target) history.replaceState(null, "", target);
    }
    if (skipRender) return;
    if (next === "accounts") onAccountsShown();
    else if (next === "overview") renderOverview();
    else if (next === "sandbox") renderSandbox();
    else if (next === "spaces") renderSpaces();
    else renderLogs();
}

function renderAll(forceQuota = false) {
    renderOverview();
    renderLogs();
    if (state.activeTab === "sandbox") renderSandbox();
    if (state.activeTab === "spaces") renderSpaces();
    renderAccounts({
        ensure: state.activeTab === "accounts",
        forceQuota: state.activeTab === "accounts" && forceQuota,
    });
}

let overviewRequest = 0;

async function loadOverview() {
    const request = ++overviewRequest;
    const key = state.key;
    const range = $("overview-range").value;
    const summary = await api("/admin/quota?activity=1&window=" + encodeURIComponent(range));
    if (request !== overviewRequest || key !== state.key) return;
    if (summary?.activity) {
        state.summary = summary;
    } else {
        const logs = await api("/admin/requests?limit=" + Number.MAX_SAFE_INTEGER);
        if (request !== overviewRequest || key !== state.key) return;
        state.summary = overviewFromLogs(logs.data, range);
    }
    renderOverview();
}

async function loadData({ quiet = false, forceQuota = false } = {}) {
    if (state.loading || !state.key) return;
    state.loading = true;
    const refreshBtn = $("refresh-btn");
    if (!quiet) {
        rememberButton(refreshBtn);
        setButtonBusy(refreshBtn, true, "Loading...");
    }
    try {
        const [accountsRes, statusRes, reqRes] = await Promise.all([
            api("/admin/accounts"),
            api("/admin/status"),
            api("/admin/requests?limit=500"),
            loadOverview(),
        ]);
        state.accounts = Array.isArray(accountsRes?.data)
            ? accountsRes.data
            : [];
        state.storage = accountsRes?.storage ?? null;
        state.status = statusRes ?? null;
        state.requests = Array.isArray(reqRes?.data) ? reqRes.data : [];
        state.requestsStorage = reqRes?.storage ?? null;
        renderAll(forceQuota);
        setGatewayStatus(true, state.status);
    } catch (e) {
        if (e.status === 401) return;
        setGatewayStatus(false, null);
        if (!quiet) toast(e.message, "error");
    } finally {
        state.loading = false;
        if (!quiet) {
            refreshBtn.disabled = false;
            refreshBtn.textContent = refreshBtn.dataset.label || "Refresh";
        }
    }
}

function openEdit(account) {
    state.editing = account;
    $("edit-id").value = account.id;
    $("edit-subtitle").textContent =
        `${account.id} Â· ${account.source === "legacy" ? "cookie.txt or environment" : "accounts.json"}`;
    $("edit-label").value = account.label;
    $("edit-enabled").checked = account.enabled;
    $("edit-cookie").value = "";
    $("edit-verify").checked = true;
    hideError($("edit-error"));
    showDialog($("edit-dialog"));
    $("edit-label").focus();
}

function closeEdit() {
    hideDialog($("edit-dialog"));
    state.editing = null;
}

function openAdd() {
    hideError($("add-error"));
    $("bulk-result").hidden = true;
    $("bulk-result").textContent = "";
    showDialog($("add-dialog"));
    $("add-label").focus();
}

async function submitEdit(event) {
    event.preventDefault();
    const id = $("edit-id").value || state.editing?.id;
    if (!id) return;
    hideError($("edit-error"));
    const label = $("edit-label").value.trim();
    if (!label) {
        showError($("edit-error"), "Enter an account label");
        return;
    }
    const patch = { label, enabled: $("edit-enabled").checked };
    const cookie = $("edit-cookie").value.trim();
    if (cookie) {
        patch.cookie = cookie;
        patch.verify = $("edit-verify").checked;
    }
    const btn = $("edit-save");
    rememberButton(btn);
    setButtonBusy(btn, true, "Saving...");
    try {
        const r = await api(`/admin/accounts/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: patch,
        });
        if (cookie) invalidateQuota(id);
        toast(
            cookie
                ? `Updated ${r.account.label}${r.verified ? " (cookie verified)" : ""}`
                : `Updated ${r.account.label}`,
            "success",
        );
        closeEdit();
        await loadData({ quiet: true });
    } catch (e) {
        if (e.status !== 401) showError($("edit-error"), e.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

async function submitAdd(event) {
    event.preventDefault();
    hideError($("add-error"));
    const label = $("add-label").value.trim();
    const cookie = $("add-cookie").value;
    const verify = $("add-verify").checked;
    if (!cookie.trim()) {
        showError($("add-error"), "Enter a cookie");
        return;
    }
    const btn = $("add-submit");
    rememberButton(btn);
    setButtonBusy(btn, true, verify ? "Verifying..." : "Saving...");
    try {
        const r = await api("/admin/accounts", {
            method: "POST",
            body: { ...(label ? { label } : {}), cookie, verify },
        });
        toast(
            `Added ${r.account.label}${r.verified ? " and verified" : ""}`,
            "success",
        );
        $("add-form").reset();
        $("add-verify").checked = true;
        hideDialog($("add-dialog"));
        await loadData({ quiet: true });
    } catch (e) {
        if (e.status !== 401) showError($("add-error"), e.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

function parseBulkInput(text) {
    const items = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        let label = null;
        let cookie = line;
        const m = line.match(/^([^|]+?)\s*\|\s*(.+)$/);
        if (m && m[2].includes("=")) {
            label = m[1].trim();
            cookie = m[2].trim();
        }
        items.push({ ...(label ? { label } : {}), cookie });
    }
    return items;
}

async function submitBulk(event) {
    event.preventDefault();
    const resultEl = $("bulk-result");
    resultEl.hidden = true;
    resultEl.textContent = "";
    const items = parseBulkInput($("bulk-input").value);
    if (!items.length) {
        resultEl.hidden = false;
        resultEl.textContent = "No cookie lines to import.";
        return;
    }
    if (items.length > 50) {
        resultEl.hidden = false;
        resultEl.textContent = "You can import up to 50 accounts at a time.";
        return;
    }
    const verify = $("bulk-verify").checked;
    const btn = $("bulk-submit");
    rememberButton(btn);
    setButtonBusy(btn, true, verify ? "Verifying..." : "Importing...");
    try {
        const r = await api("/admin/accounts/bulk", {
            method: "POST",
            body: { items, verify },
        });
        const lines = [`Accounts added: ${r.added.length}.`];
        for (const e of r.errors ?? [])
            lines.push(
                `- row ${e.index + 1}${e.label ? ` (${e.label})` : ""}: ${e.error}`,
            );
        resultEl.hidden = false;
        resultEl.textContent = lines.join("\n");
        toast(
            r.added.length
                ? `Accounts imported: ${r.added.length}${r.errors?.length ? `, ${r.errors.length} failed` : ""}`
                : "No accounts were imported",
            r.added.length ? (r.errors?.length ? "info" : "success") : "error",
        );
        if (!r.errors?.length) {
            $("bulk-input").value = "";
            $("bulk-verify").checked = false;
        }
        if (r.added.length) await loadData({ quiet: true });
    } catch (e) {
        if (e.status !== 401) {
            resultEl.hidden = false;
            resultEl.textContent = e.message;
        }
    } finally {
        setButtonBusy(btn, false);
    }
}

async function onLoginSubmit(event) {
    event.preventDefault();
    hideError($("login-error"));
    const key = $("login-key").value.trim();
    if (!key) {
        showError($("login-error"), "Enter your admin key");
        return;
    }
    const btn = $("login-submit");
    btn.disabled = true;
    btn.textContent = "Checking...";
    state.key = key;
    try {
        await api("/admin/status", { noAuthRedirect: true });
        storeKey(key, $("login-remember").checked);
        showApp();
        await loadData();
    } catch (e) {
        state.key = "";
        showLogin(
            e.status === 401
                ? "Invalid admin key"
                : e.message || "Sign-in failed",
        );
    } finally {
        btn.disabled = false;
        btn.textContent = "Sign in";
    }
}

function logout() {
    clearStoredKey();
    stopAutoRefresh();
    state.key = "";
    state.accounts = [];
    state.storage = null;
    state.status = null;
    state.summary = null;
    state.requests = [];
    state.requestsStorage = null;
    resetQuotaState();
    resetSpaces();
    hideDialog($("log-detail-dialog"));
    closeEdit();
    hideDialog($("add-dialog"));
    state.activeTab = "accounts";
    setTab("accounts", { updateHash: true, skipRender: true });
    $("login-key").value = "";
    showLogin();
}

function bindEvents() {
    $("login-form").addEventListener("submit", onLoginSubmit);
    $("overview-range").addEventListener("change", async () => {
        state.summary = null;
        renderOverview();
        if (!state.key) return;
        try {
            await loadOverview();
        } catch (e) {
            if (e.status !== 401) toast(e.message, "error");
        }
    });
    $("logout-btn").addEventListener("click", logout);
    $("refresh-btn").addEventListener("click", () =>
        loadData({ forceQuota: state.activeTab === "accounts" }),
    );
    $("add-open-btn").addEventListener("click", openAdd);
    $("add-close").addEventListener("click", () => hideDialog($("add-dialog")));
    $("add-form").addEventListener("submit", submitAdd);
    $("bulk-form").addEventListener("submit", submitBulk);
    $("edit-form").addEventListener("submit", submitEdit);
    $("edit-cancel").addEventListener("click", closeEdit);
    $("edit-close").addEventListener("click", closeEdit);
    $("edit-dialog").addEventListener("close", () => {
        state.editing = null;
    });
    const tabs = [...document.querySelectorAll(".tab-btn")];
    for (const [index, btn] of tabs.entries()) {
        btn.addEventListener("click", () => setTab(btn.dataset.tab));
        btn.addEventListener("keydown", (event) => {
            const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
            let target;
            if (event.key === "Home") target = tabs[0];
            else if (event.key === "End") target = tabs.at(-1);
            else if (Object.hasOwn(step, event.key))
                target = tabs[(index + step[event.key] + tabs.length) % tabs.length];
            else return;
            event.preventDefault();
            setTab(target.dataset.tab);
            target.focus();
        });
    }
    for (const button of document.querySelectorAll("[data-open-tab]"))
        button.addEventListener("click", () => {
            const tab = button.dataset.openTab;
            setTab(tab);
            const heading = $("page-title");
            heading.tabIndex = -1;
            heading.focus();
        });
    window.addEventListener("hashchange", () => {
        const tab = location.hash.replace(/^#/, "");
        if (VALID_TABS.includes(tab) && tab !== state.activeTab)
            setTab(tab, { updateHash: false });
    });
}

async function boot() {
    setUnauthorizedHandler(handleUnauthorized);
    setTab(
        VALID_TABS.includes(location.hash.replace(/^#/, ""))
            ? location.hash.replace(/^#/, "")
            : "overview",
        { updateHash: false, skipRender: true },
    );
    initAccountsView({
        refreshData: loadData,
        openEdit,
    });
    initLogsView();
    initSandbox();
    initSpaces();
    bindEvents();
    const stored = readStoredKey();
    if (!stored) {
        showLogin();
        return;
    }
    state.key = stored;
    try {
        await api("/admin/status");
        showApp();
        await loadData();
    } catch (e) {
        if (e.status === 401) return;
        showLogin(`Could not reach the gateway: ${e.message}`);
    }
}

boot();
