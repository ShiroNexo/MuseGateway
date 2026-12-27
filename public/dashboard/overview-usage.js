const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const windows = { "24h": DAY_MS, "7d": 7 * DAY_MS, "30d": 30 * DAY_MS };

function emptyUsage() {
    return { requests: 0, errors: 0, prompt_tokens: 0, completion_tokens: 0, images: 0 };
}

function addUsage(total, request) {
    total.requests++;
    if (request.status >= 400 || request.error) total.errors++;
    total.prompt_tokens += request.usage?.in ?? 0;
    total.completion_tokens += request.usage?.out ?? 0;
    total.images += request.usage?.images ?? 0;
}

export function overviewFromLogs(logs, range, now = Date.now()) {
    const span = windows[range];
    const since = span ? now - span : 0;
    const rows = logs.filter(({ ts }) => ts >= since && ts <= now);
    const start = span ? since : rows.reduce((earliest, row) => Math.min(earliest, row.ts), now);
    const duration = now - start;
    const bucketMs = duration <= DAY_MS ? HOUR_MS : Math.ceil(duration / (30 * DAY_MS)) * DAY_MS;
    const counts = new Array(Math.max(1, Math.ceil(duration / bucketMs))).fill(0);
    const recent = emptyUsage();
    const byAccount = Object.create(null);
    const byModel = Object.create(null);
    for (const row of rows) {
        const index = Math.min(counts.length - 1, Math.floor((row.ts - start) / bucketMs));
        counts[index]++;
        addUsage(recent, row);
        addUsage(byAccount[row.account ?? "none"] ??= emptyUsage(), row);
        addUsage(byModel[row.model ?? "unknown"] ??= emptyUsage(), row);
    }
    return {
        window: range,
        recent,
        by_account: byAccount,
        by_model: byModel,
        activity: { start, end: now, bucket_ms: bucketMs, counts },
    };
}
