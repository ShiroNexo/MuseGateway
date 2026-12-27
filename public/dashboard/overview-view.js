import { state } from "./state.js";
import { $, node, clear, fmtNumber } from "./ui.js";

const dateFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const timeFormat = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

function renderActivity() {
    const activity = state.summary?.activity;
    const counts = activity?.counts ?? [];
    const hourly = activity?.bucket_ms === 3600000;
    const format = hourly ? timeFormat : dateFormat;
    const max = Math.max(1, ...counts);
    const bars = $("activity-bars");
    const axis = $("activity-axis");
    bars.replaceChildren(...counts.map((count, index) => {
        const start = activity.start + index * activity.bucket_ms;
        const end = Math.min(start + activity.bucket_ms, activity.end);
        const label = format.format(start) + " – " + format.format(end) + " · " + fmtNumber(count) + " requests";
        const bar = node("meter");
        bar.max = max;
        bar.value = count;
        bar.title = label;
        bar.setAttribute("aria-label", label);
        return bar;
    }));
    const step = Math.ceil(counts.length / 5);
    axis.replaceChildren(...counts.map((_, index) => {
        const start = activity.start + index * activity.bucket_ms;
        const show = index === counts.length - 1 || (index % step === 0 && index < counts.length - 2);
        return node("span", "", show ? format.format(start) : "");
    }));
    const total = state.summary?.recent?.requests ?? 0;
    $("activity-note").textContent = !state.summary
        ? "Loading request activity"
        : total ? "Based on " + fmtNumber(total) + " retained requests"
            : "No retained requests in this period";
}

function usageRows(kind) {
    if (kind === "account") return state.summary?.by_account ?? {};
    return state.summary?.by_model ?? {};
}

function renderUsageTable(tbodyId, kind, fallbackLabel) {
    const tbody = $(tbodyId);
    clear(tbody);
    const entries = Object.entries(usageRows(kind))
        .map(([name, v]) => ({ name: name || fallbackLabel, ...v }))
        .sort(
            (a, b) =>
                (b.requests ?? 0) - (a.requests ?? 0) ||
                a.name.localeCompare(b.name),
        );
    if (!entries.length) {
        const tr = document.createElement("tr");
        const td = node(
            "td",
            "table-empty",
            "No retained usage in this period",
        );
        td.colSpan = 6;
        tr.append(td);
        tbody.append(tr);
        return;
    }
    for (const row of entries.slice(0, 20)) {
        const tr = document.createElement("tr");
        tr.append(node("td", "", row.name));
        tr.append(node("td", "", fmtNumber(row.requests ?? 0)));
        tr.append(node("td", "", fmtNumber(row.errors ?? 0)));
        tr.append(node("td", "", fmtNumber(row.prompt_tokens ?? 0)));
        tr.append(node("td", "", fmtNumber(row.completion_tokens ?? 0)));
        tr.append(node("td", "", fmtNumber(row.images ?? 0)));
        tbody.append(tr);
    }
}

export function renderOverview() {
    const accounts = state.accounts;
    const enabled = accounts.filter((a) => a.enabled).length;
    const connected = accounts.filter(
        (a) => a.enabled && a.status?.connected,
    ).length;
    const rate = enabled ? (connected / enabled) * 100 : 0;
    $("connection-rate").textContent = enabled ? Math.round(rate) + "%" : "–";
    $("connection-ring").setAttribute("stroke-dasharray", rate + " 100");
    const recent = state.summary?.recent ?? {};
    $("stat-accounts").textContent = fmtNumber(accounts.length);
    $("stat-enabled").textContent = fmtNumber(enabled);
    $("stat-connected").textContent = fmtNumber(connected);
    $("stat-requests").textContent = fmtNumber(recent.requests ?? 0);
    $("stat-accounts-note").textContent = accounts.length
        ? state.storage?.mode === "managed"
            ? "Saved in accounts.json"
            : "Loaded from cookie.txt or environment"
        : "Registered accounts";
    $("stat-tokens").textContent =
        `${fmtNumber(recent.prompt_tokens ?? 0)} prompt · ${fmtNumber(recent.completion_tokens ?? 0)} completion`;
    $("stat-errors").classList.toggle("has-errors", (recent.errors ?? 0) > 0);
    $("stat-errors").textContent = fmtNumber(recent.errors ?? 0);
    renderActivity();
    renderUsageTable("overview-accounts-body", "account", "No account");
    renderUsageTable("overview-models-body", "model", "No model");
}
