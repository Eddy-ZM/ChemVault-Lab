import { afterEach, describe, expect, it, vi } from "vitest";
import {
  analysisLimitsForPlan,
  billingEnforcementMode,
  resolveBillingEntitlements,
} from "../src/security/billingEntitlements";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Lab billing entitlements", () => {
  it("retains minute limits and gives every registered plan ten analyses per day", () => {
    expect(analysisLimitsForPlan("free")).toEqual({ perMinute: 2, perDay: 10 });
    expect(analysisLimitsForPlan("pro")).toEqual({ perMinute: 10, perDay: 10 });
    expect(analysisLimitsForPlan("team")).toEqual({ perMinute: 30, perDay: 10 });
    expect(analysisLimitsForPlan("enterprise")).toEqual({ perMinute: 60, perDay: 10 });
    expect(analysisLimitsForPlan("admin")).toEqual({ perMinute: 120, perDay: 10 });
    expect(analysisLimitsForPlan("anonymous")).toEqual({ perMinute: 0, perDay: 0 });
  });

  it("defaults production to enforcement and local development to shadow mode", () => {
    expect(billingEnforcementMode({ NODE_ENV: "production" })).toBe("enforce");
    expect(billingEnforcementMode({ NODE_ENV: "development" })).toBe("shadow");
  });

  it("fails closed when production billing is not configured", async () => {
    await expect(resolveBillingEntitlements({ NODE_ENV: "production" }, "user_1")).rejects.toMatchObject({
      status: 503,
      code: "BILLING_UNAVAILABLE",
    });
  });

  it("accepts only the plan resolved for the requested user", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
      ok: true,
      userId: "user_1",
      plan: "team",
      features: {},
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await resolveBillingEntitlements({
      NODE_ENV: "production",
      BILLING_SERVICE_SECRET: "server_secret",
    }, "user_1");

    expect(result).toEqual({ plan: "team", source: "billing", enforced: true });
    const request = fetchMock.mock.calls[0];
    expect(String(request[0])).toContain("userId=user_1");
    expect(new Headers(request[1]?.headers).get("authorization")).toBe("Bearer server_secret");
  });
});
