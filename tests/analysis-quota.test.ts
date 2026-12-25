// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onRequestGet } from "../functions/api/analysis-quota";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { getAnalysisQuota, analysisWindow } from "../src/security/analysisQuota";
import { authorizeAnalysisUpload, consumeAnalysisRateLimit } from "../src/security/analysisUpload";
import { analysisLimitsForPlan } from "../src/security/billingEntitlements";

// Exercise the migration and actual conditional INSERT instead of simulating a counter.
function asD1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          return {
            first: async () => statement.get(...values) ?? null,
            run: async () => statement.run(...values),
            execute: () => statement.columns().length
              ? { results: statement.all(...values) }
              : { results: [], meta: statement.run(...values) },
          };
        },
      };
    },
    async batch(statements: Array<{ execute: () => unknown }>) {
      sqlite.exec("BEGIN");
      try {
        const result = statements.map((s) => s.execute());
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

const owner = "user-system:registered";
let sqlite: DatabaseSync;
let db: D1Database;
let env: ChemVaultLabBindings;

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0005_analysis_rate_limits.sql", "utf8"));
  db = asD1(sqlite);
  env = {
    LAB_DB: db,
    LAB_BUCKET: {} as R2Bucket,
    BILLING_ENFORCEMENT_MODE: "off",
    JWT_SECRET: crypto.randomUUID(),
    NODE_ENV: "production",
  };
});

afterEach(() => sqlite.close());

async function headersFor(id = owner, provider: "lab-local" | "user-system" = "user-system") {
  const token = await createSessionTokenForIdentity(env, { id, provider, name: "Lab" });
  return { Authorization: `Bearer ${token}` };
}

function quotaResponse(headers: HeadersInit) {
  const request = new Request("https://lab.chemvault.science/api/analysis-quota?owner=other", { headers });
  return onRequestGet({ request, env } as Parameters<typeof onRequestGet>[0]);
}

function upload(headers: HeadersInit, body: BodyInit) {
  return authorizeAnalysisUpload(new Request("https://lab.chemvault.science/api/analyse", {
    method: "POST", headers, body,
  }), env);
}

describe("analysis quota", () => {
  it.each([
    ["2026-03-29T10:00Z", "2026-03-29T00:00:00.000Z", "2026-03-29T23:00:00.000Z"],
    ["2026-10-25T01:15Z", "2026-10-24T23:00:00.000Z", "2026-10-26T00:00:00.000Z"],
    ["2026-07-12T23:00Z", "2026-07-12T23:00:00.000Z", "2026-07-13T23:00:00.000Z"],
    ["2026-12-31T23:59Z", "2026-12-31T00:00:00.000Z", "2027-01-01T00:00:00.000Z"],
  ])("finds both London midnights for %s", (time, start, resetAt) => {
    expect(analysisWindow(Date.parse(time))).toEqual({ start, resetAt });
  });

  it("retains short-term throttling and rejects the eleventh submission at the daily boundary", async () => {
    const now = Date.parse("2026-07-13T22:59:55Z");
    const free = analysisLimitsForPlan("free");
    const pro = analysisLimitsForPlan("team");
    expect((await consumeAnalysisRateLimit(db, owner, free, now)).allowed).toBe(true);
    expect((await consumeAnalysisRateLimit(db, owner, free, now)).allowed).toBe(true);
    expect(await consumeAnalysisRateLimit(db, owner, free, now)).toMatchObject({ allowed: false, scope: "minute" });
    const results = await Promise.all(Array.from({ length: 15 }, () => consumeAnalysisRateLimit(db, owner, pro, now)));
    expect(results.filter((r) => r.allowed)).toHaveLength(8);
    expect(results.at(-1)).toMatchObject({ allowed: false, scope: "daily", retryAfterSeconds: 5 });
    expect((await getAnalysisQuota(db, owner, now)).remaining).toBe(0);
    expect((await getAnalysisQuota(db, owner, now + 5000)).remaining).toBe(10);
    expect((await getAnalysisQuota(db, "other", now)).remaining).toBe(10);
  });

  it("honours previous daily usage without counting the midnight minute bucket twice", async () => {
    const now = Date.parse("2026-12-24T00:00Z");
    const { start } = analysisWindow(now);
    sqlite.prepare("INSERT INTO lab_analysis_rate_limits VALUES (?, ?, ?, 9)").run(`${owner}:day:${start}`, owner, start);
    const result = await consumeAnalysisRateLimit(db, owner, analysisLimitsForPlan("free"), now);
    expect(result).toMatchObject({ allowed: true, quota: { remaining: 0 } });
  });

  it("counts a combined upload once and refunds only its own reservation, even on duplicate calls", async () => {
    const headers = await headersFor();
    const form = new FormData();
    form.append("files", new File(["a"], "a.txt"));
    form.append("files", new File(["b"], "b.txt"));
    const first = await upload(headers, form);
    if (first.error) throw new Error("Upload unexpectedly denied");
    expect(first.files).toHaveLength(2);
    expect(first.quota).toMatchObject({ limit: 10, remaining: 9 });
    expect((await upload(headers, form)).error).toBeNull();
    await Promise.all([first.releaseQuota(), first.releaseQuota()]);
    const response = await quotaResponse(headers);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ quota: first.quota });
    expect(await (await quotaResponse(await headersFor("user-system:other"))).json()).toMatchObject({ quota: { remaining: 10 } });
  });

  it("does not consume daily quota for malformed or invalid uploads", async () => {
    const headers = await headersFor();
    expect((await upload(headers, "bad body")).error?.status).toBe(400);
    expect((await upload(headers, new FormData())).error?.status).toBe(413);
    expect((await getAnalysisQuota(db, owner)).remaining).toBe(10);
  });

  it("blocks guests, invalid tokens and local sessions on both endpoints", async () => {
    const local = await headersFor(owner, "lab-local");
    const invalid = await headersFor("invalid");
    for (const [headers, status] of [[{}, 401], [{ Authorization: "Bearer bad" }, 401], [local, 403], [invalid, 403]] as const) {
      expect((await quotaResponse(headers)).status).toBe(status);
      expect((await upload(headers, "invalid")).error?.status).toBe(status);
    }
    expect((await getAnalysisQuota(db, owner)).remaining).toBe(10);
  });

  it("returns 429 and a reset time after ten, and fails closed if D1 is unavailable", async () => {
    const headers = await headersFor();
    const { start } = analysisWindow();
    sqlite.prepare("INSERT INTO lab_analysis_rate_limits VALUES (?, ?, ?, 10)").run(`${owner}:day:${start}`, owner, start);
    const rejected = await upload(headers, new FormData());
    expect(rejected.error?.status).toBe(429);
    expect(Number(rejected.error?.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await rejected.error?.json()).toMatchObject({ code: "ANALYSIS_DAILY_QUOTA_EXCEEDED", quota: { remaining: 0 } });
    sqlite.exec("DROP TABLE lab_analysis_rate_limits");
    expect((await quotaResponse(headers)).status).toBe(503);
    expect((await upload(headers, new FormData())).error?.status).toBe(503);
  });
});
