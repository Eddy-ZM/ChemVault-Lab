// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onRequestGet as subscription } from "../functions/api/billing/subscription";
import { onRequestGet as contact, onRequestPost as postMessage } from "../functions/api/contact";
import { onRequestGet as developer } from "../functions/api/developers/usage";
import { onRequestGet as current } from "../functions/api/usage/current-month";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { InfoPage } from "../src/pages/InfoPage";
import { UsagePage } from "../src/pages/UsagePage";

const now = "2026-02-05T08:30:00.000Z";
const owner = "user-system:user";
const day = "2026-02-05T00:00:00.000Z";
let db: DatabaseSync;
let env: ChemVaultLabBindings;
let request: Request;

function call(handler: typeof current, req = request) {
  return handler({ request: req, env } as Parameters<typeof current>[0]);
}

function save(id: string, owner: string, timestamp: string, sizes: number[]) {
  db.prepare("INSERT INTO lab_analyses VALUES(?,?,?,'hidden title','unknown',?,'complete','hidden.xlsx','{}','','{}')")
    .run(id, owner, timestamp, sizes.length);
  sizes.forEach((size, index) => {
    db.prepare("INSERT INTO lab_files VALUES(?,?,?,'hidden filename','text/csv',?,'hidden key',?)")
      .run(id + index, id, owner, size, timestamp);
  });
}

describe("account usage", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    db = new DatabaseSync(":memory:");
    for (const name of readdirSync("migrations").filter((item) => item.endsWith(".sql")).sort()) {
      db.exec(readFileSync("migrations/" + name, "utf8"));
    }
    const storage = {
      prepare: (sql: string) => ({
        bind: (...args: string[]) => ({
          first: async () => db.prepare(sql).get(...args),
          all: async () => ({ results: db.prepare(sql).all(...args) }),
        }),
      }),
    };
    env = {
      LAB_DB: storage as unknown as D1Database, JWT_SECRET: "test-secret",
      BILLING_ENFORCEMENT_MODE: "off", ANALYSIS_FREE_DAILY_LIMIT: "8",
    };
    const token = await createSessionTokenForIdentity(env, { id: owner, name: "Owner", provider: "user-system" });
    request = new Request("https://lab.example/api/usage/current-month?ownerId=other&projectId=other", {
      headers: { Authorization: "Bearer " + token },
    });
  });

  afterEach(() => {
    db.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("uses the verified subject, UTC month and real source sizes without consuming quota", async () => {
    save("a", owner, "2026-01-31T23:00:00-01:00", [17, 18]);
    save("b", owner, now, [20]);
    save("other", "other", now, [4096]);
    save("older", owner, "2026-02-01T00:30:00+01:00", [2048]);
    save("future", owner, "2026-02-06T00:00:00Z", [1024]);
    db.prepare("INSERT INTO lab_projects VALUES('p',?,'ws','Lab','day','day')").run(owner);
    db.prepare("INSERT INTO lab_project_analyses VALUES('b',?,'p')").run(owner);
    db.prepare("INSERT INTO lab_analysis_rate_limits VALUES(?,?,?,?)").run(owner + ":day:" + day, owner, day, 3);
    const response = await call(current);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const payload = await response.json();
    expect(payload).toMatchObject({
      plan: null, monthStart: "2026-02-01T00:00:00.000Z", asOf: now,
      documentsUsed: 2, projectsUsed: 2, filesUsed: 3, sourceBytes: 55, filesLimit: null,
      costLimitUsd: null, estimatedCostUsedUsd: null, storageLimitMb: null,
      analysisQuota: { effectivePlan: "free", source: "disabled", perDay: 10, attempts: 3, remaining: 7 },
      recentRecords: [{ documentId: "b", projectId: "p", workspaceId: "ws" }, { documentId: "a", projectId: "lab-project-user-system-user" }],
    });
    expect(JSON.stringify(payload)).not.toContain("hidden");
    expect(db.prepare("SELECT request_count FROM lab_analysis_rate_limits").get()?.request_count).toBe(3);
    db.exec("DELETE FROM lab_files WHERE analysis_id='a'");
    expect(await (await call(current)).json()).toMatchObject({ sourceBytes: null, storageUsedMb: null });
  });

  it("returns the verified billing plan and the same request limits as upload enforcement", async () => {
    env.BILLING_ENFORCEMENT_MODE = "enforce";
    env.BILLING_SERVICE_SECRET = "test-billing";
    env.ANALYSIS_PRO_DAILY_LIMIT = "9";
    const billing = vi.fn(async () => Response.json({ ok: true, plan: "pro", userId: owner }));
    vi.stubGlobal("fetch", billing);
    db.prepare("INSERT INTO lab_analysis_rate_limits VALUES(?,?,?,?)").run(owner + ":day:" + day, owner, day, 12);
    expect(await (await call(subscription)).json()).toMatchObject({
      subscription: null,
      planLimits: { plan: "pro", analysesPerDay: 10, analysesPerMinute: 10, monthlyAiFileLimit: null },
      usage: { filesUsed: 0, analysisQuota: { remaining: 0, source: "billing", billingEnforced: true } },
    });
    expect(billing).toHaveBeenCalledTimes(1);
    billing.mockResolvedValueOnce(Response.json({ ok: true, plan: "enterprise", userId: "other" }));
    expect((await call(current)).status).toBe(503);
  });

  it("reports missing API telemetry without counting all saved analyses as API calls", async () => {
    save("a", owner, now, [25]);
    expect(await (await call(developer)).json()).toMatchObject({
      available: false, requestsThisMonth: null, estimatedAiCostUsd: null,
      extractionJobsCreatedByApi: null, rateLimit: null, analysisQuota: { perDay: 10 },
    });
  });

  it.each([
    ["2026-03-29T00:00:00.000Z", "2026-03-29T23:00:00.000Z"],
    ["2026-10-24T23:00:00.000Z", "2026-10-26T00:00:00.000Z"],
  ])("counts reservations and legacy usage across the London day starting at %s", async (start, reset) => {
    vi.setSystemTime(new Date(Date.parse(start) + 60_000));
    const token = await createSessionTokenForIdentity(env, { id: owner, name: "Owner", provider: "user-system" });
    const req = new Request(request.url, { headers: { Authorization: "Bearer " + token } });
    const add = db.prepare("INSERT INTO lab_analysis_rate_limits VALUES(?,?,?,?)");
    add.run(owner + ":day:" + start, owner, start, 2);
    add.run("analysis-reservation:1", owner, start, 1);
    add.run("analysis-reservation:2", "other", start, 5);
    add.run(owner + ":minute:" + start, owner, start, 4);
    expect(await (await call(current, req)).json()).toMatchObject({
      analysisQuota: { perDay: 10, attempts: 3, remaining: 7, resetsAt: reset },
    });
    db.prepare("DELETE FROM lab_analysis_rate_limits WHERE id=?").run("analysis-reservation:1");
    expect(await (await call(current, req)).json()).toMatchObject({ analysisQuota: { attempts: 2, remaining: 8 } });
  });

  it("does not offer worker quota through the legacy local billing bypass", async () => {
    env.LAB_LOCAL_BILLING_BYPASS = "true";
    const token = await createSessionTokenForIdentity(env, { id: "local", name: "Local", provider: "lab-local" });
    const req = new Request(request.url, { headers: { Authorization: "Bearer " + token } });
    save("a", "local", now, [20]);
    expect(await (await call(current, req)).json()).toMatchObject({
      documentsUsed: 1, canBatchExtract: false, analysisQuota: { perDay: 0, remaining: 0, perMinute: 0 },
    });
  });

  it("distinguishes anonymous, unavailable and genuinely empty results", async () => {
    for (const handler of [current, subscription, developer]) {
      expect((await call(handler, new Request(request.url))).status).toBe(401);
    }
    expect(await (await call(current)).json()).toMatchObject({ documentsUsed: 0, recentRecords: [], sourceBytes: 0 });
    env.LAB_DB = undefined;
    expect((await call(current)).status).toBe(503);
  });
});

describe("contact and usage pages", () => {
  it("exposes the published contact channel and declines direct messages", async () => {
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    try {
      const info = await (await contact()).json();
      expect(info.email).toBe("contact@chemvault.science");
      const body = await postMessage();
      expect(body.status).toBe(405);
      expect(await body.json()).toMatchObject({ ok: false, mailto: info.mailto });
      const html = renderToStaticMarkup(<InfoPage kind="contact" />);
      expect(html).toContain(info.mailto);
      expect(html).not.toContain("<form");
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("labels browser-only history separately and does not invent downloads", () => {
    vi.stubGlobal("localStorage", { getItem: () => null });
    try {
      const html = renderToStaticMarkup(<UsagePage />);
      expect(html).toContain("Browser history");
      expect(html).not.toContain("Potential downloads");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
