import { state } from "./state.js";

const KEY_STORAGE = "muse_admin_key_v1";
let unauthorizedHandler = () => {};

export function setUnauthorizedHandler(fn) {
    unauthorizedHandler = fn;
}

export class ApiError extends Error {
    constructor(status, message, data) {
        super(message);
        this.status = status;
        this.data = data;
    }
}

async function request(path, options) {
    const headers = { Authorization: `Bearer ${state.key}` };
    const init = { method: options.method ?? "GET", headers, signal: options.signal };
    if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(options.body);
    }
    let res;
    try {
        res = await fetch(path, init);
    } catch (e) {
        throw new ApiError(0, `Could not reach the gateway: ${e.message}`);
    }
    if (res.ok) return res;
    const data = await readJson(res);
    const message = data?.error?.message ?? `HTTP ${res.status}`;
    if (res.status === 401 && !options.noAuthRedirect && !options.signal?.aborted)
        unauthorizedHandler(message);
    throw new ApiError(res.status, message, data);
}

async function readJson(res) {
    const raw = await res.text();
    let data = null;
    try {
        data = raw ? JSON.parse(raw) : null;
    } catch {}
    return data;
}

export async function api(path, options = {}) {
    return readJson(await request(path, options));
}

export async function apiBlob(path, options = {}) {
    return (await request(path, options)).blob();
}


export function clearStoredKey() {
    try {
        localStorage.removeItem(KEY_STORAGE);
        sessionStorage.removeItem(KEY_STORAGE);
    } catch {}
}

export function storeKey(key, remember) {
    clearStoredKey();
    try {
        (remember ? localStorage : sessionStorage).setItem(KEY_STORAGE, key);
    } catch {}
}

export function readStoredKey() {
    try {
        return (
            sessionStorage.getItem(KEY_STORAGE) ||
            localStorage.getItem(KEY_STORAGE) ||
            ""
        );
    } catch {
        return "";
    }
}
