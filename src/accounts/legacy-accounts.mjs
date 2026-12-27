import { readFile } from "node:fs/promises";

function addJson(list, raw, prefix) {
    const data = JSON.parse(raw);
    if (!Array.isArray(data))
        throw Error(
            "cookie JSON file must contain an array of cookie strings or {label, cookie}",
        );
    data.forEach((item, i) =>
        typeof item === "string"
            ? list.push({ cookie: item, label: `${prefix}${i + 1}` })
            : list.push({
                  cookie: item.cookie,
                  label: item.label ?? `${prefix}${i + 1}`,
              }),
    );
}

export function parseLegacyCookieText(raw, prefix = "file") {
    const list = [];
    if (!raw?.trim()) return list;
    const text = raw.replace(/^\uFEFF/, "").trim();
    if (text.startsWith("[")) {
        addJson(list, text, prefix);
        return list;
    }
    for (const [i, line] of text.split(/\r?\n/).entries()) {
        const value = line.trim();
        if (!value || value.startsWith("#")) continue;
        const match = value.match(/^([\w.-]+)\s*\|\s*(.+)$/);
        if (match && match[2].includes("="))
            list.push({ cookie: match[2].trim(), label: match[1] });
        else list.push({ cookie: value, label: `${prefix}${i + 1}` });
    }
    return list;
}

export async function loadLegacyAccounts({
    cookieFile,
    env = process.env,
} = {}) {
    const list = [];
    if (env.MUSE_COOKIES) {
        const raw = env.MUSE_COOKIES.trim();
        if (raw.startsWith("[")) addJson(list, raw, "env");
        else
            raw.split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)
                .forEach((cookie, i) =>
                    list.push({ cookie, label: `env${i + 1}` }),
                );
    }
    if (env.MUSE_COOKIE)
        list.push({ cookie: env.MUSE_COOKIE, label: "cookie" });
    let raw = null;
    if (cookieFile) {
        try {
            raw = await readFile(cookieFile, "utf8");
        } catch {}
    }
    list.push(...parseLegacyCookieText(raw));
    const seen = new Set();
    return list.filter(
        (item) =>
            item.cookie && !seen.has(item.cookie) && seen.add(item.cookie),
    );
}
