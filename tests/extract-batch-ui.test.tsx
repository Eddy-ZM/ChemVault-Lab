import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithAuth } from "../src/auth/client";
import { BatchInfo } from "../src/pages/BatchInfo";

vi.mock("../src/auth/client", () => ({
  fetchWithAuth: vi.fn(),
  getStoredToken: () => "test-session",
  startUserSystemLogin: vi.fn(),
}));

const api = vi.mocked(fetchWithAuth);
const queued = {
  status: "queued", totalItems: 1, failedItems: 0, completedItems: 0, progress: 0,
  items: [{ id: "first", status: "queued", fileName: "run.csv" }],
};
const limited = (code: string) => Response.json({ code }, { status: 429, headers: { "Retry-After": "3" } });
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function start(code: string) {
  api.mockResolvedValueOnce(Response.json(queued)).mockResolvedValueOnce(limited(code));
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[{ pathname: "/batch/test", state: { runBatch: true } }]}>
        <Routes><Route path="/batch/:id" element={<BatchInfo />} /></Routes>
      </MemoryRouter>,
    );
  });
  await advance(100);
  expect(api).toHaveBeenNthCalledWith(2, "/api/batch/jobs/test/process", expect.objectContaining({ method: "POST" }));
}

describe("foreground batch runner", () => {
  it("waits for Retry-After before continuing a minute-limited batch", async () => {
    await start("ANALYSIS_RATE_LIMITED");
    expect(container.textContent).toContain("resume automatically in 3 seconds");
    api.mockResolvedValueOnce(Response.json({ ...queued, status: "completed", completedItems: 1, progress: 1 }))
      .mockResolvedValueOnce(Response.json({ ...queued, status: "completed", completedItems: 1, progress: 1 }));
    await advance(2999);
    expect(api).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(api.mock.calls.filter(([path]) => String(path).endsWith("/process"))).toHaveLength(2);
    expect(container.textContent).toContain("1/1 completed");
  });

  it("stops and offers manual resume at the UK midnight boundary", async () => {
    api.mockResolvedValue(Response.json(queued));
    await start("ANALYSIS_DAILY_QUOTA_EXCEEDED");
    expect(container.textContent).toContain("after midnight UK time");
    expect(container.textContent).toContain("Resume");
    await advance(90_000);
    expect(api.mock.calls.filter(([path]) => String(path).endsWith("/process"))).toHaveLength(1);
  });

  it("cancels the retry timer when leaving the batch", async () => {
    await start("ANALYSIS_RATE_LIMITED");
    await act(async () => root.render(null));
    await advance(60_000);
    expect(api).toHaveBeenCalledTimes(2);
  });
});
