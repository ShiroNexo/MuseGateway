import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "./paths.mjs";

const DEFAULT_ENV_FILE = join(PROJECT_ROOT, ".env");

function parseEnvValue(raw) {
    const value = raw.trim();
    if (value.startsWith('"') && value.endsWith('"')) {
        return value
            .slice(1, -1)
            .replace(/\\n/g, "\n")
            .replace(/\\r/g, "\r")
            .replace(/\\t/g, "\t")
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, "\\");
    }
    if (value.startsWith("'") && value.endsWith("'")) {
        return value.slice(1, -1);
    }
    return value.replace(/\s+#.*$/, "").trim();
}

export function loadEnv(file = DEFAULT_ENV_FILE) {
    let text;
    try {
        text = readFileSync(file, "utf8");
    } catch (e) {
        if (e.code === "ENOENT") return false;
        throw e;
    }
    for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const entry = trimmed.startsWith("export ")
            ? trimmed.slice("export ".length).trim()
            : trimmed;
        const eq = entry.indexOf("=");
        if (eq <= 0) continue;
        const key = entry.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        const value = parseEnvValue(entry.slice(eq + 1));
        if (process.env[key] === undefined) process.env[key] = value;
    }
    return true;
}

export const ENV_FILE = DEFAULT_ENV_FILE;
