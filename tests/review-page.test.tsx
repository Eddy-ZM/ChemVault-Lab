import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredAnalysisRecord } from "../src/files/types";
import { ReviewPage } from "../src/pages/ReviewPage";
import { fetchWithAuth } from "../src/auth/client";
import { loadWorkspaceRecords } from "../src/storage/workspaceRecords";

vi.mock("../src/auth/client", () => ({ fetchWithAuth: vi.fn() }));
vi.mock("../src/storage/workspaceRecords", () => ({ loadWorkspaceRecords: vi.fn() }));

const issue = { type: "quality", message: "Check units", severity: "high" };
const record = {
  id: "extract-old", date: "2026-01-01", experimentTitle: "Imported analysis",
  analysis: { warnings: [issue], missing_data: [] },
} as unknown as StoredAnalysisRecord;

let root: Root;
let container: HTMLDivElement;
const button = (label: string) => Array.from(container.querySelectorAll("button")).find((element) => element.textContent === label);
const render = () => act(async () => {
  root.render(
    <MemoryRouter initialEntries={["/documents/old/review"]}>
      <Routes><Route path="/documents/:id/review" element={<ReviewPage />} /></Routes>
    </MemoryRouter>,
  );
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("Review page", () => {
  it("opens a former Extract URL, submits the current revision and refreshes the history", async () => {
    vi.mocked(loadWorkspaceRecords).mockResolvedValueOnce({ source: "remote", records: [record] });
    await render();
    expect(container.textContent).toContain("Imported analysis");
    expect(button("Normalize records")).toBeDefined();
    const change = { itemId: "extract-old:warning:0", status: "approved", updatedAt: "2026-02-01", reason: "Source checked" };
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json(change));
    vi.mocked(loadWorkspaceRecords).mockResolvedValueOnce({
      source: "remote", records: [{ ...record, analysis: { ...record.analysis, review_history: [change] } } as StoredAnalysisRecord],
    });
    await act(async () => { button("Approve")!.click(); });
    expect(fetchWithAuth).toHaveBeenCalledWith("/api/review-items/extract-old%3Awarning%3A0", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ status: "approved", expectedRevision: 0, reason: "" }),
    }));
    expect(button("Reopen")).toBeDefined();
    expect(container.textContent).toContain("History (1)");
    expect(container.textContent).toContain("Source checked");
    await act(async () => { button("Open (0)")!.click(); });
    expect(container.querySelector("article")).toBeNull();
  });

  it("does not report success when the server detects a concurrent change", async () => {
    vi.mocked(loadWorkspaceRecords).mockResolvedValueOnce({ source: "remote", records: [record] });
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({ error: "Reload before saving." }, { status: 409 }));
    await render();
    await act(async () => { button("Reject")!.click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Reload before saving.");
    expect(button("Open (1)")).toBeDefined();
  });

  it("leaves unauthenticated local previews read-only", async () => {
    vi.mocked(loadWorkspaceRecords).mockResolvedValueOnce({ source: "local", records: [record] });
    await render();
    expect(container.textContent).toContain("Check units");
    expect(button("Approve")).toBeUndefined();
    expect(button("Normalize records")).toBeUndefined();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});
