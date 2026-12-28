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
import { initProxyView, refreshProxyView, resetProxyView } from "./proxy-view.js";

let otpFlowId = null;
let otpRevision = 0;
let addRevision = 0;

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
    proxies: ["Proxies", "Choose the outbound connection for all Muse accounts."],
    logs: ["Request logs", "Inspect request status, latency, and errors."],
    sandbox: ["Sandbox Explorer", "Browse workspace files by Muse account."],
    spaces: ["Spaces", "Generate images, video, and speech, or run a Space action."],
};
const VALID_TABS = Object.keys(TAB_COPY);

function showLogin(message = "") {
    resetProxyView();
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
        ? `Online · uptime ${fmtUptime(status?.uptime_s)}`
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

    else if (next === "proxies") refreshProxyView();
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
    if (state.activeTab === "proxies") refreshProxyView();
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
        `${account.id} · ${account.source === "legacy" ? "cookie.txt or environment" : "accounts.json"}`;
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

function resetAddDialog() {
    addRevision++;
    for (const form of document.querySelectorAll(".add-panels form")) form.reset();
    hideError($("add-error"));
    resetOtpCode();
    $("bulk-result").hidden = true;
    $("bulk-result").textContent = "";
}

function openAdd() {
    resetAddDialog();
    const initial = document.querySelector('input[name="add-method"][value="otp-form"]');
    initial.checked = true;
    selectAddMethod(initial);
    showDialog($("add-dialog"));
    $("otp-email").focus();
}

function selectAddMethod(method) {
    for (const form of document.querySelectorAll(".add-panels form"))
        form.hidden = form.id !== method.value;
}

function setOtpStep(flowId) {
    otpFlowId = flowId;
    const sent = Boolean(flowId);
    $("otp-code-field").hidden = !sent;
    $("otp-code").disabled = !sent;
    $("otp-code").value = "";
    $("otp-verify").hidden = !sent;
    $("otp-help").hidden = sent;
    $("otp-status").hidden = !sent;
    const send = $("otp-send");
    send.classList.toggle("primary", !sent);
    send.classList.toggle("secondary", sent);
    send.dataset.label = sent ? "Resend code" : "Send code";
    send.textContent = send.dataset.label;
}

function resetOtpCode() {
    otpRevision++;
    setOtpStep(null);
    $("otp-status").textContent = "";
    hideError($("otp-error"));
}

async function submitOtpSend() {
    if ($("otp-send").disabled || $("otp-verify").disabled) return;
    hideError($("otp-error"));
    const email = $("otp-email").value.trim();
    if (!$("otp-email").validity.valid) {
        showError($("otp-error"), "Enter a valid Muse account email.");
        $("otp-email").focus();
        return;
    }
    const revision = otpRevision;
    const btn = $("otp-send");
    rememberButton(btn);
    setButtonBusy(btn, true, "Sending...");
    try {
        const r = await api("/admin/auth/otp/start", {
            method: "POST",
            body: { email },
        });
        if (revision !== otpRevision) return;
        setOtpStep(r.flow_id);
        $("otp-status").textContent = `Code sent to ${r.email}.`;
        if (!$("otp-form").hidden) $("otp-code").focus();
    } catch (e) {
        if (revision === otpRevision && e.status !== 401) showError($("otp-error"), e.message);
    } finally {
        setButtonBusy(btn, false);
    }
}

async function submitOtpVerify(event) {
    event.preventDefault();
    if ($("otp-send").disabled || $("otp-verify").disabled) return;
    hideError($("otp-error"));
    if (!otpFlowId) return submitOtpSend();
    const revision = otpRevision;
    const code = $("otp-code").value.trim();
    if (!/^\d{6}$/.test(code)) {
        showError($("otp-error"), "Enter the 6-digit code");
        return;
    }
    const label = $("otp-label").value.trim();
    const btn = $("otp-verify");
    rememberButton(btn);
    setButtonBusy(btn, true, "Verifying...");
    try {
        const r = await api("/admin/auth/otp/verify", {
            method: "POST",
            body: {
                flow_id: otpFlowId,
                code,
                ...(label ? { label } : {}),
            },
        });
        toast(
            `Added ${r.account.label}${r.verified ? " and verified" : ""}`,
            "success",
        );
        if (revision === otpRevision) {
            $("otp-form").reset();
            resetOtpCode();
            if (!$("otp-form").hidden) hideDialog($("add-dialog"));
        }
        await loadData({ quiet: true });
    } catch (e) {
        if (revision === otpRevision && e.status !== 401) showError($("otp-error"), e.message);
    } finally {
        setButtonBusy(btn, false);
    }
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
    const revision = addRevision;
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
        if (revision === addRevision) {
            $("add-form").reset();
            if (!$("add-form").hidden) hideDialog($("add-dialog"));
        }
        await loadData({ quiet: true });
    } catch (e) {
        if (revision === addRevision && e.status !== 401) showError($("add-error"), e.message);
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
    const revision = addRevision;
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
        if (revision === addRevision) {
            resultEl.hidden = false;
            resultEl.textContent = lines.join("\n");
        }
        toast(
            r.added.length
                ? `Accounts imported: ${r.added.length}${r.errors?.length ? `, ${r.errors.length} failed` : ""}`
                : "No accounts were imported",
            r.added.length ? (r.errors?.length ? "info" : "success") : "error",
        );
        if (revision === addRevision && !r.errors?.length) $("bulk-form").reset();
        if (r.added.length) await loadData({ quiet: true });
    } catch (e) {
        if (revision === addRevision && e.status !== 401) {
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
    for (const method of document.querySelectorAll('input[name="add-method"]'))
        method.addEventListener("change", () => selectAddMethod(method));
    $("add-dialog").addEventListener("close", () => {
        if (!$("add-dialog").open) resetAddDialog();
    });
    $("add-form").addEventListener("submit", submitAdd);
    $("otp-email").addEventListener("input", resetOtpCode);
    $("otp-form").addEventListener("submit", submitOtpVerify);
    $("otp-send").addEventListener("click", submitOtpSend);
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
    initProxyView();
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
