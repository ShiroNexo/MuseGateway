import assert from "node:assert/strict";
import {
    classifySessions,
    normalizeRetentionPolicy,
    retentionPolicyFromQuery,
    SESSION_RETENTION_DEFAULTS,
} from "../../src/sessions/session-retention.mjs";

assert.deepEqual(
    normalizeRetentionPolicy({
        hot_days: "0.5",
        frequent_uses: "4.9",
        max_sessions: "abc",
        ignored: 1,
    }),
    {
        ...SESSION_RETENTION_DEFAULTS,
        hot_days: 0.5,
        frequent_uses: 4,
    },
);
assert.deepEqual(
    retentionPolicyFromQuery(
        new URLSearchParams("warm_days=2&max_sessions=50&ignored=1"),
    ),
    { warm_days: "2", max_sessions: "50" },
);

const HOUR = 3_600_000;
const DAY = 86_400_000;
const now = 1_800_000_000_000;
const sessions = [
    { id: "primary", title: "Main", primary: true, thread: false },
    { id: "recent-hot", updated_at_ms: now - 1 * HOUR },
    { id: "frequent-hot", updated_at_ms: now - 3 * DAY },
    { id: "warm-active", updated_at_ms: now - 12 * HOUR },
    { id: "warm-frequent", updated_at_ms: now - 2 * DAY },
    { id: "cold-old", updated_at_ms: now - 10 * DAY },
    { id: "cold-never", updated_at_ms: now - 200 * DAY },
];
const usage = {
    "frequent-hot": {
        first_used_ms: now - 5 * DAY,
        last_used_ms: now - 3 * DAY,
        uses: 3,
        recent_uses: [now - 5 * DAY, now - 4 * DAY, now - 3 * DAY],
    },
    "warm-frequent": {
        first_used_ms: now - 10 * DAY,
        last_used_ms: now - 2 * DAY,
        uses: 4,
        recent_uses: [now - 6 * DAY, now - 2 * DAY],
    },
    "cold-old": {
        first_used_ms: now - 12 * DAY,
        last_used_ms: now - 10 * DAY,
        uses: 1,
        recent_uses: [now - 10 * DAY],
    },
    "pinned-old": {
        first_used_ms: now - 100 * DAY,
        last_used_ms: now - 100 * DAY,
        uses: 1,
        recent_uses: [now - 100 * DAY],
        pinned: true,
    },
};
sessions.push({ id: "pinned-old", updated_at_ms: now - 100 * DAY });

const r = classifySessions(sessions, usage, {
    now,
    policy: { newest_keep: 0 },
});
const byId = Object.fromEntries(r.sessions.map((s) => [s.id, s]));
assert.equal(SESSION_RETENTION_DEFAULTS.hot_days, 0.25);
assert.equal(SESSION_RETENTION_DEFAULTS.warm_days, 1);
assert.equal(SESSION_RETENTION_DEFAULTS.max_sessions, 200);
assert.equal(byId.primary.tier, "pinned");
assert.equal(byId["pinned-old"].tier, "pinned");
assert.equal(byId["recent-hot"].tier, "hot");
assert.equal(byId["frequent-hot"].tier, "hot");
assert.match(byId["frequent-hot"].reasons.join(" "), /frequent 3 uses\/7d/);
assert.equal(byId["warm-active"].tier, "warm");
assert.equal(byId["warm-frequent"].tier, "warm");
assert.match(byId["warm-frequent"].reasons.join(" "), /frequent 2 uses\/7d/);
assert.equal(byId["cold-old"].tier, "cold");
assert.equal(byId["cold-old"].candidate, true);
assert.equal(byId["cold-never"].candidate, true);
assert.equal(r.counts.pinned, 2);
assert.equal(r.counts.hot, 2);
assert.equal(r.counts.warm, 2);
assert.equal(r.counts.cold, 2);
assert.equal(r.counts.candidates, 2);

const newest = classifySessions(
    [
        { id: "a", updated_at_ms: now - 200 * DAY },
        { id: "b", updated_at_ms: now - 200 * DAY },
        { id: "c", updated_at_ms: now - 200 * DAY + 1 },
        { id: "d", updated_at_ms: now - 200 * DAY + 2 },
    ],
    {},
    { now, policy: { newest_keep: 2, max_sessions: 100 } },
);
assert.equal(newest.sessions.filter((s) => s.keep).length, 2);
assert.equal(newest.sessions.filter((s) => s.candidate).length, 2);

const capacity = classifySessions(
    Array.from({ length: 5 }, (_, i) => ({
        id: `warm-${i}`,
        updated_at_ms: now - 12 * HOUR - i,
    })),
    {},
    { now, policy: { newest_keep: 0, max_sessions: 2 } },
);
assert.equal(capacity.counts.warm, 5);
assert.equal(capacity.counts.candidates, 3);
assert.equal(capacity.sessions.filter((s) => s.keep).length, 2);
assert.ok(
    capacity.sessions
        .filter((s) => s.candidate)
        .every((s) => s.reasons.includes("capacity>2")),
);

const frequentKeep = classifySessions(
    [
        {
            id: "frequent",
            updated_at_ms: now - 3 * DAY,
        },
        ...Array.from({ length: 4 }, (_, i) => ({
            id: `warm-${i}`,
            updated_at_ms: now - 12 * HOUR,
        })),
    ],
    {
        frequent: {
            first_used_ms: now - 5 * DAY,
            last_used_ms: now - 3 * DAY,
            uses: 3,
            recent_uses: [now - 5 * DAY, now - 4 * DAY, now - 3 * DAY],
        },
    },
    { now, policy: { newest_keep: 0, max_sessions: 1 } },
);
const byId2 = Object.fromEntries(frequentKeep.sessions.map((s) => [s.id, s]));
assert.equal(byId2.frequent.tier, "hot");
assert.equal(byId2.frequent.candidate, false);
assert.equal(frequentKeep.counts.candidates, 4);
assert.equal(frequentKeep.sessions.filter((s) => s.keep).length, 1);

const grace = classifySessions(
    [{ id: "new-grace", updated_at_ms: now - 2 * DAY }],
    {
        "new-grace": {
            first_used_ms: now - 1 * HOUR,
            last_used_ms: now - 2 * DAY,
            uses: 1,
            recent_uses: [now - 2 * DAY],
        },
    },
    { now, policy: { newest_keep: 0 } },
);
assert.equal(grace.sessions[0].tier, "hot");
assert.match(grace.sessions[0].reasons.join(" "), /new<=0\.25d/);

console.log("session retention tests: ok");
