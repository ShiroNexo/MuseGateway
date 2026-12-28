import { state } from "./state.js";
import { api } from "./api.js";
import {
    $,
    node,
    clear,
    toast,
    fmtNumber,
    fmtWhen,
    fmtReset,
    rememberButton,
    setButtonBusy,
    badge,
} from "./ui.js";

const QUOTA_TTL_MS = 5 * 60 * 1000;
const QUOTA_ERROR_TTL_MS = 60 * 1000;
const QUOTA_CONCURRENCY = 3;
const quotaQueue = [];
const quotaInFlight = new Set();
let quotaGeneration = 0;
let ctx = null;

function statusInfo(account) {
    if (!account.enabled) return { cls: "", text: "Disabled" };
    const s = account.status ?? {};
    if (s.connected) return { cls: "connected", text: "Connected" };
    if (s.cooldown_ms > 0)
        return {
            cls: "cooldown",
            text: `Cooldown ${Math.ceil(s.cooldown_ms / 1000)} dtk`,
        };
    if (s.connecting) return { cls: "", text: "Menyambung..." };
    if (s.last_error) return { cls: "error", text: "Error" };
    return { cls: "", text: "Disconnected" };
}

function cookieBadge(label, present, optional = false) {
    const b = badge(label, present ? "ok" : optional ? "" : "missing");
    b.title = present
        ? `${label} ada di cookie`
        : `${label} is missing from the cookie`;
    return b;
}

function filteredAccounts() {
    const q = state.accountsView.query.trim().toLowerCase();
    const filter = state.accountsView.filter;
    return state.accounts.filter((a) => {
        if (q && !`${a.label} ${a.id}`.toLowerCase().includes(q)) return false;
        if (filter === "active") return a.enabled;
        if (filter === "inactive") return !a.enabled;
        if (filter === "connected")
            return Boolean(a.enabled && a.status?.connected);
        if (filter === "error")
            return Boolean(
                a.status?.last_error || (a.status?.cooldown_ms ?? 0) > 0,
            );
        return true;
    });
}

function computeView() {
    const rows = filteredAccounts();
    const pageSize = state.accountsView.pageSize;
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    if (state.accountsView.page > pages) state.accountsView.page = pages;
    if (state.accountsView.page < 1) state.accountsView.page = 1;
    const start = (state.accountsView.page - 1) * pageSize;
    return {
        rows,
        pages,
        start,
        pageSize,
        pageRows: rows.slice(start, start + pageSize),
    };
}

function renderQuotaMini(q) {
    const plan = q.plan ?? {};
    const usage = q.usage ?? {};
    const topup = q.topup ?? {};
    const percent = Math.max(0, Math.min(100, Number(usage.percentUsed) || 0));
    const box = node("div", "quota-cell");

    const head = node("div", "quota-cell-head");
    head.append(
        node(
            "span",
            "quota-plan-small",
            plan.name ?? plan.tierId ?? "Paket Muse",
        ),
    );
    head.append(node("span", "quota-pct", `${percent}%`));
    box.append(head);

    const progress = document.createElement("progress");
    progress.className = "quota-progress";
    progress.max = 100;
    progress.value = percent;
    progress.setAttribute("aria-label", "Quota used");
    progress.title = `${plan.name ?? plan.tierCode ?? "Plan"} · ${usage.quotaStatus ?? "-"} · ${usage.rowValueLabel ?? `${percent}% digunakan`}`;
    box.append(progress);

    const resetAt =
        usage.resetsAtIso ?? (usage.resetsAt ? usage.resetsAt * 1000 : null);
    box.append(
        node(
            "p",
            "quota-meta",
            `Reset ${fmtReset(resetAt)} · ${usage.quotaStatus ?? "-"}`,
        ),
    );
    const topupLine = node(
        "p",
        "quota-meta quota-meta-clip",
        `Top-up: ${topup.rowValueLabel ?? "0% digunakan"}`,
    );
    topupLine.title = topup.rowValueLabel ?? "";
    box.append(topupLine);
    return box;
}

function quotaCell(account) {
    const td = document.createElement("td");
    const q = state.quotas.get(account.id);
    if (!q || q.loading) {
        td.append(node("div", "quota-loading-inline", "Loading quota..."));
    } else if (q.error) {
        const err = node("div", "quota-error-inline", "Could not load quota");
        err.title = q.error;
        td.append(err);
    } else if (q.data) {
        td.append(renderQuotaMini(q.data));
    } else {
        td.append(node("div", "quota-loading-inline", "Loading quota..."));
    }
    return td;
}

function renderAccountRow(account) {
    const status = account.status ?? {};
    const info = account.cookie_info ?? {};
    const st = statusInfo(account);
    const tr = document.createElement("tr");
    tr.dataset.accountId = account.id;

    const accountTd = document.createElement("td");
    const cell = node("div", "account-cell");
    const main = node("div", "account-cell-main");
    const titleRow = node("div", "account-title-row");
    const title = node("strong", "account-title", account.label);
    title.title = account.label;
    titleRow.append(title);
    titleRow.append(node("span", `status-pill ${st.cls}`.trim(), st.text));
    main.append(titleRow);
    const idRow = node("div", "account-id-row");
    idRow.append(node("span", "account-id", account.id));
    idRow.append(
        badge(account.source === "legacy" ? "legacy" : "managed", "warn"),
    );
    main.append(idRow);
    if (account.profile) {
        const bits = [];
        const name = [account.profile.first_name, account.profile.last_name]
            .filter(Boolean).join(" ");
        if (name) bits.push(name);
        if (account.profile.date_of_birth) bits.push(`DOB ${account.profile.date_of_birth}`);
        if (bits.length)
            main.append(node("div", "account-id profile-line", bits.join(" · ")));
    }
    const toggle = node("label", "switch");
    toggle.title = account.enabled ? "Disable account" : "Enable account";
    const toggleInput = document.createElement("input");
    toggleInput.type = "checkbox";
    toggleInput.checked = account.enabled;
    toggleInput.dataset.action = "toggle";
    toggleInput.dataset.id = account.id;
    toggleInput.setAttribute("aria-label", `Enable account ${account.label}`);
    toggle.append(toggleInput, node("span", "switch-track"));
    cell.append(main, toggle);
    accountTd.append(cell);
    if (status.last_error) {
        const err = node(
            "div",
            "account-error",
            `Last error: ${status.last_error}`,
        );
        err.title = status.last_error;
        accountTd.append(err);
    }
    tr.append(accountTd);

    const cookiesTd = document.createElement("td");
    const cookies = node("div", "cookie-badges");
    cookies.append(cookieBadge("hatch_sess", info.has_sess));
    cookies.append(cookieBadge("hatch_vml", info.has_vml));
    cookies.append(cookieBadge("hatch_gw", info.has_gw, true));
    cookies.append(badge(`${info.count ?? 0} cookie`));
    cookiesTd.append(cookies);
    tr.append(cookiesTd);

    tr.append(quotaCell(account));

    const poolTd = document.createElement("td");
    const pool = node("div", "pool-stats");
    pool.append(
        node(
            "span",
            "",
            `Requests ${fmtNumber(status.requests ?? 0)} · Failures ${fmtNumber(status.failures ?? 0)}`,
        ),
    );
    pool.append(
        node(
            "span",
            "",
            `Last used: ${status.last_used_ms ? fmtWhen(status.last_used_ms) : "Never"}`,
        ),
    );
    poolTd.append(pool);
    tr.append(poolTd);

    const actionsTd = document.createElement("td");
    const actions = node("div", "row-actions");
    const testBtn = node("button", "btn secondary small-btn", "Test");
    testBtn.type = "button";
    testBtn.dataset.action = "test";
    testBtn.dataset.id = account.id;
    testBtn.title = "Open a new Noise connection to verify the cookie";
    const diagnoseBtn = node("button", "btn secondary small-btn", "Diagnose");
    diagnoseBtn.type = "button";
    diagnoseBtn.dataset.action = "diagnose";
    diagnoseBtn.dataset.id = account.id;
    diagnoseBtn.disabled = !account.enabled;
    diagnoseBtn.title = account.enabled
        ? "Probe this account and report connection diagnostics"
        : "Enable the account first";
    const reconnectBtn = node("button", "btn secondary small-btn", "Reconnect");
    reconnectBtn.type = "button";
    reconnectBtn.dataset.action = "reconnect";
    reconnectBtn.dataset.id = account.id;
    reconnectBtn.disabled = !account.enabled;
    reconnectBtn.title = account.enabled
        ? "Reset cooldown and reconnect the account"
        : "Enable the account first";
    const editBtn = node("button", "btn ghost small-btn", "Edit");
    editBtn.type = "button";
    editBtn.dataset.action = "edit";
    editBtn.dataset.id = account.id;
    const deleteBtn = node("button", "btn danger small-btn", "Delete");
    deleteBtn.type = "button";
    deleteBtn.dataset.action = "delete";
    deleteBtn.dataset.id = account.id;
    actions.append(testBtn, diagnoseBtn, reconnectBtn, editBtn, deleteBtn);
    actionsTd.append(actions);
    tr.append(actionsTd);

    return tr;
}

export function renderAccounts({ ensure = true, forceQuota = false } = {}) {
    const view = computeView();
    const accounts = state.accounts;
    const meta = `${fmtNumber(accounts.length)} accounts · ${fmtNumber(accounts.filter((a) => a.enabled).length)} enabled · ${fmtNumber(accounts.filter((a) => a.enabled && a.status?.connected).length)} connected · source: ${state.storage?.mode === "managed" ? "accounts.json" : "cookie.txt/env"}`;
    $("accounts-meta").textContent = accounts.length
        ? meta
        : "No accounts registered";

    const tbody = $("accounts-body");
    clear(tbody);
    const tableWrap = tbody.closest(".table-wrap");
    const empty = $("accounts-empty");
    const emptyTitle = $("accounts-empty-title");
    const emptyNote = $("accounts-empty-note");
    const footer = $("accounts-footer");

    if (!accounts.length) {
        tableWrap.hidden = true;
        footer.hidden = true;
        empty.hidden = false;
        emptyTitle.textContent = "No accounts yet";
        emptyNote.textContent =
            "Add a Muse account to start using the gateway.";
        $("quota-refresh-btn").disabled = true;
        return;
    }

    $("quota-refresh-btn").disabled = view.rows.length === 0;
    if (!view.rows.length) {
        tableWrap.hidden = true;
        footer.hidden = true;
        empty.hidden = false;
        emptyTitle.textContent = "No matching accounts";
        emptyNote.textContent =
            "Try a different search or status filter.";
        return;
    }

    empty.hidden = true;
    tableWrap.hidden = false;
    for (const account of view.pageRows)
        tbody.append(renderAccountRow(account));

    footer.hidden = false;
    const end = Math.min(view.rows.length, view.start + view.pageSize);
    $("accounts-page-info").textContent =
        `Showing ${view.start + 1}-${end} of ${fmtNumber(view.rows.length)} accounts`;
    $("accounts-page-num").textContent =
        `${state.accountsView.page} / ${view.pages}`;
    $("accounts-prev").disabled = state.accountsView.page <= 1;
    $("accounts-next").disabled = state.accountsView.page >= view.pages;

    if (ensure && state.activeTab === "accounts")
        ensureVisibleQuotas({ force: forceQuota, pageRows: view.pageRows });
}

function ensureVisibleQuotas({ force = false, pageRows = null } = {}) {
    if (state.activeTab !== "accounts") return;
    const rows = pageRows ?? computeView().pageRows;
    const now = Date.now();
    let scheduled = false;
    for (const account of rows) {
        if (quotaInFlight.has(account.id) || quotaQueue.includes(account.id))
            continue;
        const q = state.quotas.get(account.id);
        if (!force) {
            if (q?.loading) continue;
            if (q?.data && q.at && now - q.at < QUOTA_TTL_MS) continue;
            if (q?.error && q.at && now - q.at < QUOTA_ERROR_TTL_MS) continue;
        }
        state.quotas.set(account.id, {
            loading: true,
            error: null,
            data: q?.data ?? null,
            at: q?.at ?? null,
        });
        quotaQueue.push(account.id);
        scheduled = true;
    }
    if (scheduled) {
        renderAccounts({ ensure: false });
        drainQuotaQueue();
    }
}

async function fetchQuota(id, generation = quotaGeneration) {
    try {
        const data = await api(
            `/admin/accounts/${encodeURIComponent(id)}/quota`,
        );
        if (generation !== quotaGeneration) return;
        state.quotas.set(id, {
            data,
            at: Date.now(),
            loading: false,
            error: null,
        });
    } catch (e) {
        if (generation !== quotaGeneration) return;
        state.quotas.set(id, {
            data: null,
            at: Date.now(),
            loading: false,
            error: e.message ?? "Could not fetch quota",
        });
    }
}

function drainQuotaQueue() {
    while (quotaInFlight.size < QUOTA_CONCURRENCY && quotaQueue.length) {
        const id = quotaQueue.shift();
        if (quotaInFlight.has(id)) continue;
        const generation = quotaGeneration;
        quotaInFlight.add(id);
        fetchQuota(id, generation).finally(() => {
            if (generation !== quotaGeneration) return;
            quotaInFlight.delete(id);
            renderAccounts({ ensure: false });
            drainQuotaQueue();
        });
    }
}

async function toggleAccount(account, input) {
    const wanted = input.checked;
    input.disabled = true;
    try {
        await api(`/admin/accounts/${encodeURIComponent(account.id)}`, {
            method: "PATCH",
            body: { enabled: wanted },
        });
        toast(
            `${account.label} ${wanted ? "enabled" : "disabled"}`,
            "success",
        );
        input.disabled = false;
        await ctx.refreshData({ quiet: true });
    } catch (e) {
        input.checked = !wanted;
        input.disabled = false;
        if (e.status !== 401) toast(e.message, "error");
    }
}

async function withRowBusy(btn, text, fn) {
    rememberButton(btn);
    setButtonBusy(btn, true, text);
    try {
        await fn();
    } catch (e) {
        if (e.status !== 401) toast(e.message, "error");
    } finally {
        setButtonBusy(btn, false);
    }
}

async function testAccount(account, btn) {
    await withRowBusy(btn, "Testing...", async () => {
        const r = await api(
            `/admin/accounts/${encodeURIComponent(account.id)}/test`,
            { method: "POST" },
        );
        toast(
            `Connection test passed for ${account.label}${r.latency_ms != null ? ` (${r.latency_ms} ms)` : ""}`,
            "success",
        );
        await ctx.refreshData({ quiet: true });
    });
}

async function diagnoseAccount(account, btn) {
    await withRowBusy(btn, "Diagnosing...", async () => {
        const r = await api(
            `/admin/accounts/${encodeURIComponent(account.id)}/diagnose`,
            { method: "POST" },
        );
        if (r.probe?.ok) {
            toast(
                `${account.label} probe passed${r.probe.latency_ms != null ? ` (${r.probe.latency_ms} ms)` : ""}`,
                "success",
            );
        } else {
            toast(
                `${account.label} probe failed at ${r.probe?.stage ?? "connect"}: ${r.probe?.error ?? "unknown error"}`,
                "error",
            );
        }
        await ctx.refreshData({ quiet: true });
    });
}

async function reconnectAccount(account, btn) {
    await withRowBusy(btn, "Reconnecting...", async () => {
        const r = await api(
            `/admin/accounts/${encodeURIComponent(account.id)}/reconnect`,
            { method: "POST" },
        );
        toast(
            `${account.label} reconnected${r.latency_ms != null ? ` (${r.latency_ms} ms)` : ""}`,
            "success",
        );
        await ctx.refreshData({ quiet: true });
    });
}

async function deleteAccount(account, btn) {
    if (
        !window.confirm(
            `Delete "${account.label}" and its saved cookie?`,
        )
    )
        return;
    await withRowBusy(btn, "Deleting...", async () => {
        await api(`/admin/accounts/${encodeURIComponent(account.id)}`, {
            method: "DELETE",
        });
        state.quotas.delete(account.id);
        toast(`Deleted ${account.label}`, "success");
        await ctx.refreshData({ quiet: true });
    });
}

export function initAccountsView(context) {
    ctx = context;
    const view = state.accountsView;
    $("account-search").value = view.query;
    $("account-filter").value = view.filter;
    $("account-page-size").value = String(view.pageSize);

    $("account-search").addEventListener("input", (e) => {
        state.accountsView.query = e.target.value;
        state.accountsView.page = 1;
        renderAccounts();
    });
    $("account-filter").addEventListener("change", (e) => {
        state.accountsView.filter = e.target.value;
        state.accountsView.page = 1;
        renderAccounts();
    });
    $("account-page-size").addEventListener("change", (e) => {
        state.accountsView.pageSize = Number(e.target.value) || 10;
        state.accountsView.page = 1;
        renderAccounts();
    });
    $("quota-refresh-btn").addEventListener("click", () => {
        ensureVisibleQuotas({ force: true });
    });
    $("accounts-prev").addEventListener("click", () => {
        if (state.accountsView.page > 1) {
            state.accountsView.page -= 1;
            renderAccounts();
        }
    });
    $("accounts-next").addEventListener("click", () => {
        const { pages } = computeView();
        if (state.accountsView.page < pages) {
            state.accountsView.page += 1;
            renderAccounts();
        }
    });

    $("accounts-body").addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-action]");
        if (!btn) return;
        const account = state.accounts.find((a) => a.id === btn.dataset.id);
        if (!account) return;
        if (btn.dataset.action === "edit") ctx.openEdit(account);
        else if (btn.dataset.action === "test") testAccount(account, btn);
        else if (btn.dataset.action === "diagnose")
            diagnoseAccount(account, btn);
        else if (btn.dataset.action === "reconnect")
            reconnectAccount(account, btn);
        else if (btn.dataset.action === "delete") deleteAccount(account, btn);
    });
    $("accounts-body").addEventListener("change", (e) => {
        const input = e.target.closest('input[data-action="toggle"]');
        if (!input) return;
        const account = state.accounts.find((a) => a.id === input.dataset.id);
        if (account) toggleAccount(account, input);
    });
}

export function onAccountsShown({ forceQuota = false } = {}) {
    renderAccounts({ ensure: true, forceQuota });
}

export function invalidateQuota(id) {
    state.quotas.delete(id);
}

export function resetQuotaState() {
    quotaGeneration += 1;
    quotaQueue.length = 0;
    quotaInFlight.clear();
    state.quotas.clear();
}
