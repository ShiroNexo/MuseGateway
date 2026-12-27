import { loadEnv } from "../src/config/env.mjs";
import { SESSION_RETENTION_KEYS } from "../src/sessions/session-retention.mjs";

loadEnv();

const BASE = (process.env.MUSE_BASE_URL ?? "http://127.0.0.1:18610").replace(
    /\/+$/,
    "",
);
const KEY =
    process.env.MUSE_ADMIN_KEY ?? process.env.MUSE_API_KEY ?? process.env.KEY;
const POLICY_FLAGS = new Map(
    SESSION_RETENTION_KEYS.map((key) => [`--${key.replace(/_/g, "-")}`, key]),
);
const USAGE = `Usage: node scripts/session-cleanup.mjs [options]

Options:
  --all                  Show protected sessions as well
  --json                 Print the full API response as JSON
  --help                 Show this help

Policy overrides:
${[...POLICY_FLAGS.keys()].map((flag) => `  ${flag} <number>`).join("\n")}
`;

function parseArgs(argv) {
    const options = { json: false, all: false, help: false, policy: {} };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--json") {
            options.json = true;
            continue;
        }
        if (arg === "--all") {
            options.all = true;
            continue;
        }
        if (arg === "--help" || arg === "-h") {
            options.help = true;
            continue;
        }
        const separator = arg.indexOf("=");
        const flag = separator >= 0 ? arg.slice(0, separator) : arg;
        const key = POLICY_FLAGS.get(flag);
        if (!key) throw Error(`Unknown option: ${arg}`);
        let value;
        if (separator >= 0) {
            value = arg.slice(separator + 1);
        } else {
            value = argv[++i];
            if (value == null || value.startsWith("--"))
                throw Error(`Missing value for ${flag}`);
        }
        options.policy[key] = value;
    }
    return options;
}

let args;
try {
    args = parseArgs(process.argv.slice(2));
} catch (e) {
    console.error(e.message);
    console.error(`\n${USAGE}`);
    process.exit(1);
}
if (args.help) {
    console.log(USAGE.trimEnd());
    process.exit(0);
}
if (!KEY) {
    console.error("Set MUSE_ADMIN_KEY (or MUSE_API_KEY/KEY) first.");
    process.exit(1);
}

const query = new URLSearchParams(args.policy);
const response = await fetch(
    BASE + "/admin/sessions/retention" + (query.size ? `?${query}` : ""),
    {
        headers: { Authorization: "Bearer " + KEY },
        signal: AbortSignal.timeout(15000),
    },
);
const data = await response.json().catch(() => null);
if (!response.ok || data?.object !== "session.retention") {
    console.error(data?.error?.message ?? `HTTP ${response.status}`);
    process.exit(1);
}
if (args.json) {
    console.log(JSON.stringify(data, null, 2));
    process.exit(0);
}

const formatDate = (ms) => {
    if (!ms) return "-";
    return new Date(Number(ms)).toLocaleString("en-US", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
    });
};
const formatSession = (session) => {
    const title = session.title
        ? ` | ${String(session.title).slice(0, 70)}`
        : "";
    const reasons = session.reasons?.length
        ? ` | ${session.reasons.join(", ")}`
        : "";
    return `  ${session.id} | last ${formatDate(session.last_used_ms)} | uses=${session.uses} recent=${session.recent_uses} | ${session.tier}${title}${reasons}`;
};
const policy = data.policy;
const counts = data.counts;
console.log(
    `Session retention: total=${data.sessions.length} pinned=${counts.pinned} hot=${counts.hot} warm=${counts.warm} cold=${counts.cold} candidates=${counts.candidates}`,
);
console.log(
    `Policy: hot<=${policy.hot_days}d (${Math.round(policy.hot_days * 24 * 60)}m) or >=${policy.frequent_uses} uses/${policy.frequent_days}d, new<=${policy.new_grace_days}d, newest=${policy.newest_keep}; warm<=${policy.warm_days}d; max=${policy.max_sessions}; cold or over-capacity sessions are deletion candidates.`,
);
const candidates = data.sessions.filter((session) => session.candidate);
console.log("\nDeletion candidates (cold or over capacity):");
if (!candidates.length) console.log("  (none)");
else for (const session of candidates) console.log(formatSession(session));
if (args.all) {
    for (const tier of ["pinned", "hot", "warm"]) {
        const sessions = data.sessions.filter(
            (session) => session.tier === tier,
        );
        console.log(`\n${tier.toUpperCase()} (${sessions.length}):`);
        for (const session of sessions) console.log(formatSession(session));
    }
} else {
    console.log(
        "\nUse --all to list protected sessions or --json for the full response.",
    );
}
console.log(
    "\nPinned, frequently used, new, and newest sessions are protected. The Muse Noise API has no session delete RPC yet; remove candidates manually in the Muse web app.",
);
