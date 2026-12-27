export function $(id) {
    return document.getElementById(id);
}

export function node(tag, className = "", text = "") {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== "") el.textContent = text;
    return el;
}

export function clear(el) {
    el.replaceChildren();
}

export function showError(el, message) {
    el.textContent = message ?? "Something went wrong";
    el.hidden = false;
}

export function hideError(el) {
    el.hidden = true;
    el.textContent = "";
}

export function fmtNumber(n) {
    return new Intl.NumberFormat("en-US").format(Number(n) || 0);
}

export function fmtWhen(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "-";
    return d.toLocaleString("en-US", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
    });
}

export function fmtFull(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "-";
    return d.toLocaleString("en-US", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
    });
}

export function fmtReset(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "-";
    return d.toLocaleString("en-US", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
    });
}

export function fmtUptime(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h}j ${m}m`;
    if (m > 0) return `${m}m`;
    return `${s}d`;
}

export function toast(message, type = "info") {
    const region = $("toast-region");
    const el = node("div", `toast ${type}`, message);
    region.append(el);
    setTimeout(() => el.remove(), type === "error" ? 7000 : 4500);
}

export function rememberButton(btn) {
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
}

export function setButtonBusy(btn, busy, label) {
    btn.disabled = busy;
    btn.textContent = busy ? label : btn.dataset.label || btn.textContent;
}

export function badge(text, cls = "") {
    return node("span", `badge ${cls}`.trim(), text);
}

export function hideDialog(dialog) {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
}

export function showDialog(dialog) {
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
}
