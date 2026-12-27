const DAY_MS = 86_400_000;
export const SESSION_RETENTION_DEFAULTS = Object.freeze({
    hot_days: 0.25,
    warm_days: 1,
    frequent_days: 7,
    frequent_uses: 3,
    warm_uses: 2,
    new_grace_days: 0.25,
    newest_keep: 10,
    max_sessions: 200,
});
export const SESSION_RETENTION_KEYS = Object.freeze(
    Object.keys(SESSION_RETENTION_DEFAULTS),
);
const COUNT_KEYS = new Set([
    "frequent_uses",
    "warm_uses",
    "newest_keep",
    "max_sessions",
]);
const TIER_ORDER = { pinned: 0, hot: 1, warm: 2, cold: 3 };
const toMs = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n < 1e12 ? n * 1000 : n;
};

export function normalizeRetentionPolicy(input = {}) {
    const p = { ...SESSION_RETENTION_DEFAULTS };
    if (!input || typeof input !== "object") return p;
    for (const key of SESSION_RETENTION_KEYS) {
        if (!(key in input)) continue;
        const raw = input[key];
        if (raw == null || raw === "") continue;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) continue;
        p[key] = COUNT_KEYS.has(key) ? Math.floor(n) : n;
    }
    return p;
}

export function retentionPolicyFromQuery(searchParams) {
    const raw = {};
    if (!searchParams || typeof searchParams.get !== "function") return raw;
    for (const key of SESSION_RETENTION_KEYS) {
        const value = searchParams.get(key);
        if (value != null && value !== "") raw[key] = value;
    }
    return raw;
}

export function classifySessions(
    sessions = [],
    usage = {},
    { now = Date.now(), policy = {} } = {},
) {
    const p = normalizeRetentionPolicy(policy);
    const rows = (Array.isArray(sessions) ? sessions : [])
        .filter((s) => s && typeof s === "object" && s.id)
        .map((s) => {
            const id = String(s.id);
            const u = usage?.[id] ?? null;
            const updated = toMs(s.updated_at_ms);
            const last = Math.max(updated, toMs(u?.last_used_ms));
            const first = toMs(u?.first_used_ms) || updated || last;
            const recent = Array.isArray(u?.recent_uses)
                ? u.recent_uses
                      .map(toMs)
                      .filter((ts) => ts > 0 && ts <= now + 5 * 60 * 1000)
                : [];
            return {
                source: s,
                id,
                last,
                first,
                uses: Math.max(0, Number(u?.uses) || 0),
                recent,
                usage: u,
            };
        });
    const ranked = [...rows].sort(
        (a, b) =>
            b.last - a.last ||
            String(a.source.id).localeCompare(String(b.source.id)),
    );
    const rank = new Map(ranked.map((r, i) => [r.id, i + 1]));
    const hardProtected = new Set();
    const out = rows.map((r) => {
        const s = r.source;
        const recentUses = r.recent.filter(
            (ts) => now - ts <= p.frequent_days * DAY_MS,
        ).length;
        const idleDays = r.last
            ? Math.max(0, (now - r.last) / DAY_MS)
            : Infinity;
        const ageDays = r.first
            ? Math.max(0, (now - r.first) / DAY_MS)
            : Infinity;
        const newestRank = rank.get(r.id) ?? Infinity;
        const reasons = [];
        let tier;
        if (s.primary || r.usage?.pinned) {
            tier = "pinned";
            reasons.push(s.primary ? "primary" : "pinned");
            hardProtected.add(r.id);
        } else {
            const recent = idleDays <= p.hot_days;
            const frequent = recentUses >= p.frequent_uses;
            const young = ageDays <= p.new_grace_days;
            const newest = newestRank <= p.newest_keep;
            if (recent) reasons.push(`recent<=${p.hot_days}d`);
            if (frequent)
                reasons.push(`frequent ${recentUses} uses/${p.frequent_days}d`);
            if (young) reasons.push(`new<=${p.new_grace_days}d`);
            if (newest) reasons.push(`newest#${newestRank}<=${p.newest_keep}`);
            if (recent || frequent || young || newest) {
                tier = "hot";
                if (frequent || young || newest) hardProtected.add(r.id);
            } else if (idleDays <= p.warm_days) {
                tier = "warm";
                reasons.push(`active<=${p.warm_days}d`);
            } else if (recentUses >= p.warm_uses) {
                tier = "warm";
                reasons.push(`frequent ${recentUses} uses/${p.frequent_days}d`);
            } else {
                tier = "cold";
                reasons.push(
                    idleDays === Infinity
                        ? "no-activity"
                        : `idle>${p.warm_days}d`,
                );
                if (r.uses <= 1) reasons.push(`uses=${r.uses}`);
            }
        }
        const keep = tier !== "cold";
        return {
            id: r.id,
            title: s.title ?? null,
            thread: !!s.thread,
            primary: !!s.primary,
            archived: !!s.archived,
            updated_at_ms: toMs(s.updated_at_ms) || null,
            last_used_ms: r.last || null,
            first_used_ms: r.first || null,
            uses: r.uses,
            recent_uses: recentUses,
            newest_rank: newestRank,
            tier,
            keep,
            candidate: !keep,
            reasons,
        };
    });
    let candidateCount = out.filter((s) => s.candidate).length;
    const needCandidate = Math.max(0, out.length - p.max_sessions);
    if (candidateCount < needCandidate) {
        const priority = { cold: 0, warm: 1, hot: 2, pinned: 3 };
        const eligible = out
            .filter((s) => !s.candidate && !hardProtected.has(s.id))
            .sort(
                (a, b) =>
                    priority[a.tier] - priority[b.tier] ||
                    (a.last_used_ms ?? 0) - (b.last_used_ms ?? 0) ||
                    a.id.localeCompare(b.id),
            );
        for (const s of eligible) {
            if (candidateCount >= needCandidate) break;
            s.keep = false;
            s.candidate = true;
            s.reasons.push(`capacity>${p.max_sessions}`);
            candidateCount++;
        }
    }
    out.sort(
        (a, b) =>
            TIER_ORDER[a.tier] - TIER_ORDER[b.tier] ||
            (b.last_used_ms ?? 0) - (a.last_used_ms ?? 0) ||
            a.id.localeCompare(b.id),
    );
    const counts = { pinned: 0, hot: 0, warm: 0, cold: 0, candidates: 0 };
    for (const s of out) {
        counts[s.tier]++;
        if (s.candidate) counts.candidates++;
    }
    return { policy: p, counts, sessions: out };
}
