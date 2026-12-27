import { state } from "./state.js";
import { $, node, clear, fmtNumber, hideDialog, showDialog } from "./ui.js";

function fmtLogWhen(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "-";
    return d.toLocaleString("en-US", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });
}

function fmtLogFull(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "-";
    return d.toLocaleString("en-US", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });
}

function usageOf(r) {
    const u = r.usage ?? {};
    return {
        in: Number(u.in) || 0,
        out: Number(u.out) || 0,
        images: Number(u.images) || 0,
    };
}

function filteredLogs() {
    const query = state.logsView.query.trim().toLowerCase();
    const filter = state.logsView.filter;
    return state.requests.filter((r) => {
        const code = Number(r.status) || 0;
        if (filter === "errors" && !(code >= 400 || r.error)) return false;
        if (filter === "2xx" && !(code >= 200 && code < 300)) return false;
        if (filter === "4xx" && !(code >= 400 && code < 500)) return false;
        if (filter === "5xx" && !(code >= 500 && code < 600)) return false;
        if (!query) return true;
        const hay = [
            r.model,
            r.account,
            r.path,
            r.method,
            r.error,
            r.status,
            r.key,
            r.session,
            r.uid,
            r.ip,
            r.cache,
            r.stream === true
                ? "stream sse"
                : r.stream === false
                  ? "sync non-stream"
                  : "",
            r.finish_reason,
            r.tool,
            r.tool_calls ? `tool_calls ${r.tool_calls}` : "",
            r.tools_count ? `tools ${r.tools_count}` : "",
            r.tools_tokens ? `tools_tokens ${r.tools_tokens}` : "",
            r.tools_file,
            r.resolution,
            r.sandbox ? JSON.stringify(r.sandbox) : "",
        ]
            .filter((v) => v != null && v !== "")
            .join(" ")
            .toLowerCase();
        return hay.includes(query);
    });
}

function firstPayloadLabel(log) {
    if (log.first_payload === "tool_call") return "First tool call";
    if (log.first_payload === "text") return "First text";
    return "First payload (legacy)";
}

function statusClass(code) {
    if (code >= 500) return "server";
    if (code >= 400) return "client";
    return "ok";
}

function detailItem(label, value, { mono = false, full = false } = {}) {
    const item = node("div", `log-detail-item${full ? " full" : ""}`);
    item.append(node("span", "log-detail-label", label));
    const val = node("span", `log-detail-value${mono ? " mono" : ""}`);
    val.textContent = value == null || value === "" ? "-" : String(value);
    item.append(val);
    return item;
}

function detailBlock(label, value) {
    const item = node("div", "log-detail-item full");
    item.append(node("span", "log-detail-label", label));
    const pre = node("pre", "log-detail-pre");
    pre.textContent = value;
    item.append(pre);
    return item;
}

function openLogDetail(r) {
    const body = $("log-detail-body");
    clear(body);
    $("log-detail-subtitle").textContent =
        `${r.method ?? "-"} ${r.path ?? "-"} · ${fmtLogFull(r.ts)}`;
    const u = usageOf(r);
    const toolTokens = Number(r.tools_tokens) || 0;
    const toolsNote = toolTokens
        ? `${fmtNumber(toolTokens)} token (estimated tool catalog size added to input)`
        : "-";
    const items = [
        detailItem("Time", fmtLogFull(r.ts)),
        detailItem("Timestamp ISO", new Date(r.ts).toISOString(), {
            mono: true,
        }),
        detailItem("Method", r.method ?? "-", { mono: true }),
        detailItem("Path", r.path ?? "-", { mono: true }),
        detailItem("Status", `HTTP ${r.status ?? "-"}`),
        detailItem("Duration", `${fmtNumber(r.ms)} ms`),
        detailItem(
            firstPayloadLabel(r),
            r.stream !== true || r.first_ms == null ? "-" : `${fmtNumber(r.first_ms)} ms`,
        ),
        detailItem(
            "First upstream text",
            r.upstream_first_ms == null ? "-" : `${fmtNumber(r.upstream_first_ms)} ms`,
        ),
        detailItem("Stream", r.stream === true ? "Yes (SSE)" : "No"),
        detailItem("Finish reason", r.finish_reason ?? "-"),
        detailItem("Model", r.model ?? "-"),
        detailItem("Account", r.account ?? "-"),
        detailItem("Cache mode", r.cache ?? "-", { mono: true }),
        detailItem("Tool source", r.tool ?? "-"),
        detailItem("Tool calls", fmtNumber(r.tool_calls ?? 0)),
        detailItem("Tools count", fmtNumber(r.tools_count ?? 0)),
        detailItem("Tools tokens", toolsNote),
        detailItem("Tools file", r.tools_file ?? "-", { mono: true }),
        detailItem(
            "Input token",
            toolTokens
                ? `${fmtNumber(u.in)} (includes ${fmtNumber(toolTokens)} tools)`
                : fmtNumber(u.in),
        ),
        detailItem("Output token", fmtNumber(u.out)),
        detailItem("Total token", fmtNumber(u.in + u.out)),
        detailItem("Images", fmtNumber(u.images)),
        detailItem("Session", r.session ?? "-", { mono: true }),
        detailItem("Muse session", r.upstream_session ?? "-", { mono: true }),
        detailItem("UID", r.uid ?? "-", { mono: true }),
        detailItem("Key ID", r.key ?? "-", { mono: true }),
        detailItem("IP", r.ip ?? "-", { mono: true }),
        detailItem("Resolution", r.resolution ?? "-"),
        detailItem(
            "Storage",
            state.requestsStorage?.persisted
                ? `data/${state.requestsStorage.file ?? "requests.jsonl"}`
                : "memory",
            { mono: true },
        ),
    ];
    if (r.sandbox)
        items.push(detailBlock("Sandbox", JSON.stringify(r.sandbox, null, 2)));
    if (r.error) items.push(detailBlock("Error", r.error));
    body.append(...items);
    showDialog($("log-detail-dialog"));
}

export function initLogsView() {
    $("log-search").addEventListener("input", (e) => {
        state.logsView.query = e.target.value;
        state.logsView.page = 1;
        renderLogs();
    });
    $("log-filter").addEventListener("change", (e) => {
        state.logsView.filter = e.target.value;
        state.logsView.page = 1;
        renderLogs();
    });
    $("log-page-size").addEventListener("change", (e) => {
        state.logsView.pageSize = Number(e.target.value) || 25;
        state.logsView.page = 1;
        renderLogs();
    });
    $("logs-prev").addEventListener("click", () => {
        if (state.logsView.page > 1) {
            state.logsView.page -= 1;
            renderLogs();
        }
    });
    $("logs-next").addEventListener("click", () => {
        state.logsView.page += 1;
        renderLogs();
    });
    $("log-detail-close").addEventListener("click", () =>
        hideDialog($("log-detail-dialog")),
    );
    $("log-search").value = state.logsView.query;
    $("log-filter").value = state.logsView.filter;
    $("log-page-size").value = String(state.logsView.pageSize);
}

export function renderLogs() {
    const body = $("logs-body");
    clear(body);
    const rows = filteredLogs();
    const storage = state.requestsStorage;
    const total = storage?.total ?? state.requests.length;
    const pageSize = state.logsView.pageSize;
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    if (state.logsView.page > pages) state.logsView.page = pages;
    if (state.logsView.page < 1) state.logsView.page = 1;
    const start = (state.logsView.page - 1) * pageSize;
    const pageRows = rows.slice(start, start + pageSize);
    let meta = `${fmtNumber(total)} saved requests`;
    if (storage?.file) meta += ` in data/${storage.file}`;
    if (storage?.max)
        meta += ` · ${fmtNumber(total)}/${fmtNumber(storage.max)}`;
    if (state.logsView.query.trim() || state.logsView.filter !== "all")
        meta += ` · ${fmtNumber(rows.length)} matches`;
    if (state.requests.length) {
        const c2xx = state.requests.filter((r) => {
            const c = Number(r.status) || 0;
            return c >= 200 && c < 300;
        }).length;
        const c4xx = state.requests.filter((r) => {
            const c = Number(r.status) || 0;
            return c >= 400 && c < 500;
        }).length;
        const c5xx = state.requests.filter((r) => {
            const c = Number(r.status) || 0;
            return c >= 500;
        }).length;
        const avg = Math.round(
            state.requests.reduce((n, r) => n + (Number(r.ms) || 0), 0) /
                state.requests.length,
        );
        meta += ` · 2xx ${fmtNumber(c2xx)} · 4xx ${fmtNumber(c4xx)} · 5xx ${fmtNumber(c5xx)} · average ${fmtNumber(avg)} ms`;
    }
    $("logs-meta").textContent = meta;
    $("logs-storage").textContent = storage?.file
        ? `Saved · data/${storage.file}`
        : "Saved to disk";

    if (!pageRows.length) {
        const tr = document.createElement("tr");
        const td = node(
            "td",
            "table-empty",
            total
                ? "No logs match the filters"
                : "No /v1 requests logged yet",
        );
        td.colSpan = 11;
        tr.append(td);
        body.append(tr);
    } else {
        for (const r of pageRows) {
            const tr = document.createElement("tr");
            const timeTd = node("td", "log-time-cell");
            timeTd.append(node("span", "log-time", fmtLogWhen(r.ts)));
            timeTd.title = fmtLogFull(r.ts);
            tr.append(timeTd);
            const reqTd = document.createElement("td");
            const request = node("div", "request-cell");
            const method = node("span", "request-method", r.method ?? "-");
            const path = node("span", "request-path", r.path ?? "-");
            path.title = r.path ?? "";
            request.append(
                method,
                path,
                node("span", "log-mobile-time", fmtLogWhen(r.ts)),
            );
            reqTd.append(request);
            tr.append(reqTd);
            tr.append(node("td", "", r.model ?? "-"));
            const code = Number(r.status) || 0;
            const statusTd = document.createElement("td");
            statusTd.append(
                node(
                    "span",
                    `http-badge ${statusClass(code)}`,
                    String(code || "-"),
                ),
            );
            if (r.stream && code < 400 && r.error)
                statusTd.append(node("span", "cell-sub", "Stream error"));
            tr.append(statusTd);
            tr.append(node("td", "", r.account ?? "-"));
            const durTd = node("td", "log-duration-cell");
            durTd.append(node("span", "", `${fmtNumber(r.ms)} ms`));
            if (r.stream === true && r.first_ms != null)
                durTd.append(
                    node(
                        "span",
                        "cell-sub",
                        `${firstPayloadLabel(r)} ${fmtNumber(r.first_ms)} ms`,
                    ),
                );
            tr.append(durTd);
            const u = usageOf(r);
            const tokTd = node("td", "log-token-cell");
            tokTd.append(
                node("span", "", `${fmtNumber(u.in)} / ${fmtNumber(u.out)}`),
            );
            if (Number(r.tools_tokens) > 0)
                tokTd.append(
                    node(
                        "span",
                        "cell-sub",
                        `includes ${fmtNumber(r.tools_tokens)} tok`,
                    ),
                );
            if (u.images > 0)
                tokTd.append(
                    node("span", "cell-sub", `+${fmtNumber(u.images)} images`),
                );
            tokTd.title =
                `Input ${fmtNumber(u.in)} token` +
                (Number(r.tools_tokens) > 0
                    ? ` (includes ${fmtNumber(r.tools_tokens)} tool definition tokens)`
                    : "") +
                ` · Output ${fmtNumber(u.out)} token`;
            tr.append(tokTd);
            const modeTd = document.createElement("td");
            const modeWrap = node("div", "log-badges");
            modeWrap.append(node("span", "badge", r.cache ?? "-"));
            if (r.stream === true)
                modeWrap.append(node("span", "badge ok", "SSE"));
            else if (r.stream === false)
                modeWrap.append(node("span", "badge", "sync"));
            if (r.tools_count || r.tool_calls)
                modeWrap.append(
                    node(
                        "span",
                        "badge warn",
                        `tools ${fmtNumber(r.tools_count ?? 0)}${
                            r.tool_calls
                                ? ` · ${fmtNumber(r.tool_calls)} call`
                                : ""
                        }`,
                    ),
                );
            if (r.tool) modeWrap.append(node("span", "badge", r.tool));
            modeTd.append(modeWrap);
            tr.append(modeTd);
            const sessionTd = node("td", "log-session-cell");
            sessionTd.append(
                node(
                    "span",
                    "session-short",
                    r.session ? r.session.slice(0, 8) : "-",
                ),
            );
            sessionTd.title = [r.session, r.uid ? `uid: ${r.uid}` : null]
                .filter(Boolean)
                .join(" · ");
            tr.append(sessionTd);
            const errTd = node("td", "wrap", r.error ?? "");
            if (r.error) errTd.title = r.error;
            tr.append(errTd);
            const detailTd = document.createElement("td");
            const detailBtn = node("button", "btn ghost small-btn", "Detail");
            detailBtn.type = "button";
            detailBtn.addEventListener("click", () => openLogDetail(r));
            detailTd.append(detailBtn);
            tr.append(detailTd);
            body.append(tr);
        }
    }

    const footer = $("logs-footer");
    if (!rows.length) {
        footer.hidden = true;
        return;
    }
    footer.hidden = false;
    const end = Math.min(rows.length, start + pageSize);
    $("logs-page-info").textContent =
        `Showing ${start + 1}-${end} of ${fmtNumber(rows.length)} log`;
    $("logs-page-num").textContent = `${state.logsView.page} / ${pages}`;
    $("logs-prev").disabled = state.logsView.page <= 1;
    $("logs-next").disabled = state.logsView.page >= pages;
}
