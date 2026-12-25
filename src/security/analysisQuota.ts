import { ANALYSIS_DAILY_LIMIT } from "./billingEntitlements";

export interface AnalysisQuota {
  limit: number;
  remaining: number;
  resetAt: string;
}

const london = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  hourCycle: "h23",
});

function londonMidnight(utcDate: number) {
  // At 00:00 UTC London is either 00:00 or 01:00. Its clock changes later
  // that morning, so compute each midnight separately on 23/25-hour days.
  const hour = london.formatToParts(utcDate).find((part) => part.type === "hour")!.value;
  return new Date(utcDate - Number(hour) * 3_600_000).toISOString();
}

export function analysisWindow(now = Date.now()) {
  const parts = Object.fromEntries(london.formatToParts(now).map(({ type, value }) => [type, Number(value)]));
  const date = Date.UTC(parts.year, parts.month - 1, parts.day);
  return { start: londonMidnight(date), resetAt: londonMidnight(date + 86_400_000) };
}

// Include a pre-upgrade daily counter but never count the minute bucket
// that happens to start at midnight. Both predicates use the existing index.
const usageSql = `SELECT COALESCE(SUM(request_count), 0) AS used
  FROM lab_analysis_rate_limits
  WHERE owner_id = ? AND window_start = ? AND (id = ? OR id GLOB 'analysis-reservation:*')`;

function quotaFor(used: number, resetAt: string): AnalysisQuota {
  if (!Number.isSafeInteger(used) || used < 0) throw new Error("Invalid analysis counter");
  return { limit: ANALYSIS_DAILY_LIMIT, remaining: Math.max(0, ANALYSIS_DAILY_LIMIT - used), resetAt };
}

export async function getAnalysisQuota(db: D1Database, ownerId: string, now = Date.now()) {
  const { start, resetAt } = analysisWindow(now);
  const row = await db.prepare(usageSql).bind(ownerId, start, `${ownerId}:day:${start}`).first<{ used: number }>();
  if (!row) throw new Error("Analysis counter unavailable");
  return quotaFor(row.used, resetAt);
}

export async function reserveAnalysisQuota(db: D1Database, ownerId: string, now = Date.now()) {
  const { start, resetAt } = analysisWindow(now);
  const id = `analysis-reservation:${crypto.randomUUID()}`;
  const usageArgs = [ownerId, start, `${ownerId}:day:${start}`];
  // The check and insert are one atomic write. D1 batches the read in the
  // same transaction, so the response includes this submission exactly once.
  const [reservation, usage] = await db.batch<{ used: number }>([
    db.prepare(`INSERT INTO lab_analysis_rate_limits (id, owner_id, window_start, request_count)
                SELECT ?, ?, ?, 1 WHERE (${usageSql}) < ?`)
      .bind(id, ownerId, start, ...usageArgs, ANALYSIS_DAILY_LIMIT),
    db.prepare(usageSql).bind(...usageArgs),
  ]);
  const quota = quotaFor(usage.results[0].used, resetAt);
  if (reservation.meta.changes !== 1) {
    return { allowed: false as const, quota, retryAfterSeconds: Math.max(1, Math.ceil((Date.parse(resetAt) - now) / 1000)) };
  }
  return {
    allowed: true as const,
    reservationId: id,
    quota,
    // Deleting our own reservation is idempotent even after midnight,
    // on retries, or when other uploads for this account finish first.
    async releaseQuota(): Promise<void> {
      await db.prepare("DELETE FROM lab_analysis_rate_limits WHERE id = ? AND owner_id = ?").bind(id, ownerId).run();
    },
  };
}
