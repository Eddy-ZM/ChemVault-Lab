import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anonymous, LabSession, type Session } from "../src/auth/session-state";
import { AnalysePage } from "../src/pages/AnalysePage";

vi.mock("../src/analytics/client", () => ({ trackProductEvent: vi.fn() }));

const signedIn: Session = { state: "verified", user: { id: "test-account", name: "Test", provider: "user-system" } };
const api = vi.fn();
let root: Root;
let host: HTMLDivElement;

function quota(remaining: number, resetAfterMs = 60_000) {
  return Response.json({ quota: { remaining, limit: 10, resetAt: new Date(Date.now() + resetAfterMs).toISOString() } });
}

async function render(session = signedIn) {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/analyse"]}>
        <LabSession.Provider value={session}><AnalysePage /></LabSession.Provider>
      </MemoryRouter>,
    );
  });
}

function startButton() {
  return host.querySelector<HTMLButtonElement>(".form-actions .primary")!;
}

async function select(...files: File[]) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

describe("Lab analysis form", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", api.mockReset());
    host = document.createElement("div");
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the signed-out limit without fetching personal usage", async () => {
    await render(anonymous);
    expect(api).not.toHaveBeenCalled();
    expect(host.textContent).toContain("10 analyses per day");
    expect(host.textContent).toContain("midnight UK time");
    expect(host.querySelector('input[type="file"]')).toBeNull();
  });

  it("disables submission until the server's reset time and then refetches", async () => {
    vi.useFakeTimers();
    api.mockResolvedValueOnce(quota(0, 2_000)).mockResolvedValueOnce(quota(10));
    await render();
    expect(startButton().disabled).toBe(true);
    expect(host.textContent).toContain("0 of 10");
    await act(async () => vi.advanceTimersByTimeAsync(3_100));
    expect(host.textContent).toContain("10 of 10");
    expect(startButton().disabled).toBe(false);
  });

  it("avoids stale usage when switching accounts or when the counter fails", async () => {
    api.mockResolvedValueOnce(quota(3)).mockResolvedValueOnce(quota(12));
    await render();
    expect(host.textContent).toContain("3 of 10");
    await render({ state: "verified", user: { id: "next", name: "Another" } });
    expect(host.textContent).not.toContain("of 10 analyses");
    expect(host.textContent).toContain("10 analyses per account per day");
  });

  it("submits multiple files once, displays the pending state and refreshes usage after a busy response", async () => {
    let finish!: (response: Response) => void;
    api.mockResolvedValueOnce(quota(4))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(quota(4));
    await render();
    await select(new File(["x"], "file.csv"), new File(["y"], "notes.txt"));
    await act(async () => startButton().click());
    expect(host.querySelector('[role="timer"]')).not.toBeNull();
    expect(host.textContent).toContain("Analysing 2 files");
    expect(api.mock.calls[1][1].body.getAll("files")).toHaveLength(2);
    await act(async () => finish(Response.json({ code: "LOCAL_AI_BUSY" }, { status: 503 })));
    expect(api.mock.calls.map(([url]) => url)).toEqual(["/api/analysis-quota", "/api/analyse", "/api/analysis-quota"]);
    expect(host.textContent).toContain("4 of 10");
    expect(host.textContent).toContain("server is busy");
    expect(startButton().disabled).toBe(false);
  });

  it("rejects a second image before any upload", async () => {
    api.mockResolvedValueOnce(quota(4));
    await render();
    await select(new File(["x"], "one.png"), new File(["y"], "two.jpg"));
    await act(async () => startButton().click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("at most one image");
    expect(api).toHaveBeenCalledTimes(1);
  });

  it.each([
    [422, "LOCAL_AI_INPUT", "4,000,000 pixels in total and 4,096 pixels per side"],
    [503, "LOCAL_AI_UNAVAILABLE", "temporarily unavailable"],
    [504, "LOCAL_AI_TIMEOUT", "took too long"],
    [403, "REGISTERED_ACCOUNT_REQUIRED", "registered ChemVault account"],
    [429, "ANALYSIS_DAILY_QUOTA_EXCEEDED", "midnight UK time"],
  ] as const)("handles %s %s without exposing server details", async (status, code, expected) => {
    api.mockResolvedValueOnce(quota(1))
      .mockResolvedValueOnce(Response.json({ code, error: "upstream detail" }, { status }))
      .mockResolvedValueOnce(quota(status === 429 ? 0 : 1));
    await render();
    await select(new File(["x"], "notes.txt"));
    await act(async () => startButton().click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(expected);
    expect(startButton().disabled).toBe(status === 429);
    expect(host.textContent).not.toContain("upstream detail");
  });
});
