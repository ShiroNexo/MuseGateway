import { api } from "./api.js";
import { $, node, badge, fmtWhen, showError, hideError } from "./ui.js";

let busy = false;
let status = null;
let revision = 0;

function setBusy(value) {
    busy = value;
    $("proxy-panel").setAttribute("aria-busy", String(value));
    for (const button of $("proxy-panel").querySelectorAll("button"))
        button.disabled = value || !status;
    $("proxy-uri").readOnly = value;
}

function routeButton(label, action, id, className = "btn secondary small-btn") {
    const button = node("button", className, label);
    button.type = "button";
    button.dataset.action = action;
    button.dataset.id = id ?? "";
    return button;
}

function renderProxyStatus(view) {
    status = view;
    $("proxy-status").textContent = view.configured
        ? `Active · ${view.preview}`
        : "Active · Direct connection";
    const routes = [
        { id: null, preview: "Direct connection", last_test: view.direct_test },
        ...view.proxies,
    ];
    const list = $("proxy-list");
    list.replaceChildren();
    for (const route of routes) {
        const row = node("li", "proxy-row");
        const details = node("div", "proxy-details");
        details.append(node("span", "", route.preview));
        if (route.id === "env") details.append(badge(".env"));
        if (route.last_test) {
            const { ip, city, country, isp, tested_at_ms } = route.last_test;
            const summary = [ip, city, country, isp, "Last tested " + fmtWhen(tested_at_ms)]
                .filter(Boolean).join(" · ");
            details.append(node("span", "proxy-last-test muted small", summary));
        }
        const actions = node("div", "row-actions");
        if (view.active_id === route.id) {
            actions.append(badge("Active", "ok"));
        } else {
            const select = routeButton("Use", "select", route.id);
            select.setAttribute("aria-label", `Use ${route.preview}`);
            actions.append(select);
            if (route.removable) {
                const remove = routeButton("Delete", "delete", route.id, "btn danger small-btn");
                remove.setAttribute("aria-label", `Delete ${route.preview}`);
                actions.append(remove);
            }
        }
        row.append(details, actions);
        list.append(row);
    }
}

async function run(task) {
    if (busy) return;
    const current = revision;
    setBusy(true);
    hideError($("proxy-error"));
    try {
        await task(() => current === revision);
    } catch (error) {
        if (current === revision && error.status !== 401) showError($("proxy-error"), error.message);
    } finally {
        if (current === revision) setBusy(false);
    }
}

export function resetProxyView() {
    revision++;
    status = null;
    $("proxy-uri").value = "";
    $("proxy-list").replaceChildren();
    $("proxy-status").textContent = "Loading proxy status…";
    $("proxy-result").hidden = true;
    hideError($("proxy-error"));
    setBusy(false);
}

export function refreshProxyView() {
    return run(async current => {
        const view = await api("/admin/proxy");
        if (current()) renderProxyStatus(view);
    });
}

function updateRoute(path, options, onSuccess) {
    return run(async current => {
        const view = await api(path, options);
        if (!current()) return;
        renderProxyStatus(view);
        $("proxy-result").hidden = true;
        onSuccess?.();
    });
}

export function initProxyView() {
    $("proxy-form").addEventListener("submit", event => {
        event.preventDefault();
        const input = $("proxy-uri");
        const uri = input.value.trim();
        if (!uri) return input.focus();
        updateRoute("/admin/proxy", { method: "POST", body: { uri, activate: false } }, () => {
            input.value = "";
            input.focus();
        });
    });
    $("proxy-list").addEventListener("click", event => {
        const button = event.target.closest("button[data-action]");
        if (!button) return;
        const { id, action } = button.dataset;
        if (action === "delete") {
            updateRoute("/admin/proxy/" + encodeURIComponent(id), { method: "DELETE" });
        } else {
            updateRoute("/admin/proxy/select", { method: "POST", body: { id: id || null } });
        }
    });
    $("proxy-test").addEventListener("click", () => run(async current => {
        $("proxy-result").hidden = true;
        const result = await api("/admin/proxy/test", { method: "POST", body: {} });
        if (!current()) return;
        if (result.proxy) renderProxyStatus(result.proxy);
        const where = [result.city, result.region, result.country].filter(Boolean).join(", ");
        const out = $("proxy-result");
        out.textContent = [result.direct ? "Direct connection" : "Proxy", result.ip, where, result.isp]
            .filter(Boolean).join(" · ");
        out.hidden = false;
    }));
}
