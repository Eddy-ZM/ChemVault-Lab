// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onRequestPost as extract } from "../functions/api/batch/extract-ai";
import { onRequestPost as cancel } from "../functions/api/batch/jobs/[id]/cancel";
import { onRequestPost as processOne } from "../functions/api/batch/jobs/[id]/process";
import { onRequestPost as retry } from "../functions/api/batch/jobs/[id]/retry-failed";
import { onRequestGet as detail } from "../functions/api/batch/jobs/[id]";
import { onRequestGet as list } from "../functions/api/batch/jobs";
import { onRequestPost as upload } from "../functions/api/documents/batch-upload";
import { onRequestPost as documentExtract } from "../functions/api/documents/batch-extract-ai";
import { onRequestGet as item } from "../functions/api/jobs/[id]";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import { LocalFailure, requestExtraction } from "../src/ai/localQueue";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { analysisWindow, getAnalysisQuota, reserveAnalysisQuota } from "../src/security/analysisQuota";
import { authorizeAnalysisUpload } from "../src/security/analysisUpload";
import { attachBatchReservation, batchSourceKey, claimBatchItem, deleteBatchData, exportBatchData, type BatchDetail } from "../src/storage/batchJobs";
import { labDb } from "./helpers/labDb";

vi.mock("../src/ai/localQueue", async (original) => ({
  ...await original<typeof import("../src/ai/localQueue")>(),
  requestExtraction: vi.fn(),
}));
const findings = {
  title: "Local extraction", aim: "", experiment: "Unknown / uncertain", ocr: "", measurements: [], chemicals: [],
};
const alice = "user-system:alice";
const worker = vi.mocked(requestExtraction);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-18T16:20:00Z"));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
  worker.mockReset().mockResolvedValue(findings);
});

afterEach(() => {
  const network = fetch;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(network).not.toHaveBeenCalled();
});

function setup() {
  const objects = new Map<string, Blob>();
  const bucket = {
    put: async (key: string, value: ArrayBuffer | string) => objects.set(key, new Blob([value])),
    get: async (key: string) => objects.get(key) || null,
    delete: async (keys: string | string[]) => {
      for (const key of [keys].flat()) objects.delete(key);
    },
    list: async ({prefix}: {prefix: string}) => ({
      objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({key})),
      truncated: false,
    }),
  } as unknown as R2Bucket;
  const db = labDb();
  const env: ChemVaultLabBindings = {
    LAB_DB: db, LAB_BUCKET: bucket, AI_PROVIDER: "deepseek", JWT_SECRET: crypto.randomUUID(),
    BILLING_ENFORCEMENT_MODE: "off", LAB_LOCAL_BILLING_BYPASS: "true",
  };
  async function send(
    endpoint: PagesFunction<ChemVaultLabBindings>, id = "", body?: object, owner = "alice",
  ) {
    const headers = new Headers();
    if (owner) headers.set("Authorization", "Bearer " + await createSessionTokenForIdentity(env, {
      id: "user-system:" + owner, name: owner, provider: owner === "local" ? "lab-local" : "user-system",
    }));
    const request = new Request("https://lab.example/api/batch", {
      method: body ? "POST" : "GET", headers, body: body instanceof FormData ? body : JSON.stringify(body),
    });
    const waitUntil = vi.fn();
    const response = await endpoint({ request, params: { id }, env, waitUntil } as unknown as Parameters<typeof endpoint>[0]);
    expect(waitUntil).not.toHaveBeenCalled();
    return response;
  }
  async function start(count = 2, owner = "alice", projectId?: string) {
    const form = new FormData();
    if (projectId) form.set("project_id", projectId);
    form.set("metadata", JSON.stringify({ generateExcel: false }));
    for (let i = 0; i < count; i++) {
      // Duplicate file names must not overwrite one another.
      form.append("files", new File([`time,reading\n0,${i}\n1,${i + 1}\n`], "data.csv", { type: "text/csv" }));
    }
    const response = await send(upload, "", form, owner);
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.batchJobId).toBe(json.batchJob.id);
    expect(json.jobs.length).toBe(count);
    return json.batchJob as BatchDetail;
  }
  async function run(id: string) {
    vi.setSystemTime(Date.now() + 60_000);
    const response = await send(processOne, id, {});
    expect(response.status).toBe(200);
    return await response.json() as BatchDetail;
  }
  return { objects, db, env, send, start, run };
}

describe("Lab batches", () => {
  it("limits staging independently but shares every actual analysis slot with regular uploads", async () => {
    const { start, send, db } = setup();
    const job = await start(3);
    await start(1);
    const form = new FormData();
    form.append("files", new File(["time,value\n1,1"], "data.csv"));
    form.set("scope", "batch-upload");
    expect((await send(upload, "", form)).status).toBe(429);
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 10 });
    for (let i = 0; i < 2; i++) {
      expect((await send(processOne, job.id, {})).status).toBe(200);
    }
    const saturated = await send(processOne, job.id, {});
    expect(saturated.status).toBe(429);
    expect(saturated.headers.get("Retry-After")).toBe("60");
    expect(await saturated.json()).toMatchObject({ code: "ANALYSIS_RATE_LIMITED" });
    const normal = await send(async ({ request, env }) => {
      const auth = await authorizeAnalysisUpload(request, env);
      return auth.error || new Response();
    }, "", form);
    expect(normal.status).toBe(429);
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 8 });
    expect(worker).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await (await send(processOne, job.id, {})).json()).toMatchObject({ status: "completed" });
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 7 });
  });

  it("requires registered accounts and releases upload reservations for invalid metadata and missing projects", async () => {
    const { send, db } = setup();
    for (const endpoint of [upload, extract, processOne, retry, cancel, detail, list]) {
      expect((await send(endpoint, "unknown", {}, "local")).status).toBe(403);
    }
    const form = new FormData();
    form.append("files", new File(["time,value\n1,1"], "data.csv"));
    form.set("metadata", "{malformed");
    expect((await send(upload, "", form)).status).toBe(400);
    form.set("metadata", JSON.stringify({ projectId: "invalid" }));
    expect((await send(upload, "", form)).status).toBe(404);
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 10 });
    expect(worker).not.toHaveBeenCalled();
  });

  it("refunds a failed UK inference, never falls back and charges only the successful retry", async () => {
    const { start, run, send, db } = setup();
    const job = await start(1);
    worker.mockRejectedValueOnce(new LocalFailure("LOCAL_AI_UNAVAILABLE"));
    const failed = await run(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.items[0].error).toContain("self-hosted");
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 10 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_analyses").first("n")).toBe(0);
    expect((await send(retry, job.id, {})).status).toBe(200);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(await run(job.id)).toMatchObject({ status: "completed" });
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 9 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_batch_reservations").first("n")).toBe(0);
  });

  it("refunds failed storage and keeps the original file available for retry", async () => {
    const { start, run, db, env, objects } = setup();
    const job = await start(1);
    const source = batchSourceKey(alice, job.id, job.items[0].id);
    vi.spyOn(env.LAB_BUCKET!, "put").mockRejectedValueOnce(new Error("storage offline"));
    expect(await run(job.id)).toMatchObject({ status: "failed", failedItems: 1 });
    expect(objects.has(source)).toBe(true);
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 10 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_batch_reservations").first("n")).toBe(0);
  });

  it("verifies ambiguous database commits before releasing a charge or retrying", async () => {
    const { start, run, db } = setup();
    const job = await start(1);
    worker.mockImplementationOnce(async () => {
      const commit = db.batch.bind(db);
      vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
        await commit(statements);
        throw new Error("Lost response after commit");
      });
      return findings;
    });
    expect(await run(job.id)).toMatchObject({ status: "completed", completedItems: 1 });
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 9 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_analyses").first("n")).toBe(1);
  });

  it("releases the active attempt on cancellation without charging a second tab or writing its late result", async () => {
    const { start, run, send, db, env } = setup();
    const job = await start(2);
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<typeof findings>();
    worker.mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    });
    const inflight = run(job.id);
    await entered.promise;
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 9 });
    expect(await run(job.id)).toMatchObject({ status: "running", completedItems: 0 });
    expect(worker).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await exportBatchData(env, alice))).not.toContain("analysis-reservation:");
    expect((await send(cancel, job.id, {})).status).toBe(200);
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 10 });
    pending.resolve(findings);
    expect(await inflight).toMatchObject({ status: "cancelled", completedItems: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_analyses").first("n")).toBe(0);
  });

  it("persists separate uploads, reanalyses only explicitly selected owner/project records and preserves originals", async () => {
    const { start, run, send, db, objects } = setup();
    await db.prepare("INSERT INTO lab_projects VALUES ('p1',?,'workspace','Test','now','now')").bind(alice).run();
    const job = await start(2, "alice", "p1");
    expect(worker).not.toHaveBeenCalled();
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 10 });
    expect(job).toMatchObject({ projectId: "p1", status: "queued", totalItems: 2, completedItems: 0 });
    expect(await (await send(list)).json()).toHaveLength(1);
    expect(await (await send(list, "", undefined, "bob")).json()).toHaveLength(0);
    expect((await send(detail, job.id, undefined, "bob")).status).toBe(404);
    expect((await send(processOne, job.id, {}, "")).status).toBe(401);
    expect((await send(cancel, job.id, {}, "bob")).status).toBe(404);
    expect((await send(item, job.items[0].id, undefined, "bob")).status).toBe(404);
    expect(await run(job.id)).toMatchObject({ status: "running", completedItems: 1, progress: .5 });
    const done = await run(job.id);
    expect(done).toMatchObject({ status: "completed", completedItems: 2, progress: 1 });
    expect(done.items[0].resultId).not.toEqual(done.items[1].resultId);
    expect(worker).toHaveBeenCalledTimes(2);
    expect(worker.mock.calls[0][1]).toBe(alice);
    expect(Object.keys(worker.mock.calls[0][0]).sort()).toEqual(["LAB_BUCKET","LAB_DB"]);
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 8 });
    expect([...objects.keys()].filter((key) => key.startsWith("batches/"))).toHaveLength(0);
    expect(await (await send(item, job.items[0].id)).json()).toMatchObject({ status: "completed", attempts: 1 });
    const id = done.items[0].resultId!;
    for (const payload of [{}, { documentIds: [] }, { mode: "any" }, { project_id: "p1", mode: "all_unprocessed" }]) {
      expect((await send(extract, "", payload)).status).toBe(400);
    }
    expect((await send(extract, "", { projectId: "lab-project-user-system-alice", documentIds: [id] })).status).toBe(404);
    expect((await send(extract, "", { documentIds: [id] }, "bob")).status).toBe(404);
    expect((await send(extract, "", { projectId: "p1", documentIds: [id, "unknown"] })).status).toBe(404);
    const reprocess = await send(documentExtract, "", { document_ids: [id, id], mode: "selected_documents" });
    expect(reprocess.status).toBe(201);
    const payload = await reprocess.json();
    expect(payload.jobs).toMatchObject([{ job: { documentId: id, status: "queued" } }]);
    const selected = payload.batchJob;
    expect(selected).toMatchObject({ totalItems: 1, sourceAnalysisIds: [id] });
    const rerun = await run(selected.id);
    expect(rerun.status).toBe("completed");
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 7 });
    expect(rerun.items[0].resultId).not.toBe(id);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_project_analyses WHERE project_id='p1'").first("n")).toBe(3);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_analyses").first("n")).toBe(3);
    expect((await send(cancel, selected.id, {})).status).toBe(409);
  });

  it("retries one or all failed files using the actual staged originals and leaves successful items intact", async () => {
    const { start, run, send, objects } = setup();
    const job = await start(3);
    const keys = job.items.slice(0, 2).map((i) => batchSourceKey(alice, job.id, i.id));
    const data = keys.map((key) => objects.get(key)!);
    keys.forEach((key) => objects.delete(key));
    await run(job.id);
    await run(job.id);
    const failed = await run(job.id);
    expect(failed).toMatchObject({ failedItems: 2, completedItems: 1, status: "failed" });
    expect((await send(retry, job.id, { itemId: job.items[2].id })).status).toBe(409);
    keys.forEach((key, index) => objects.set(key, data[index]));
    expect((await send(retry, job.id, { itemId: job.items[0].id })).status).toBe(200);
    expect(await run(job.id)).toMatchObject({ failedItems: 1, completedItems: 2, status: "failed" });
    expect((await send(retry, job.id, {})).status).toBe(200);
    const done = await run(job.id);
    expect(done).toMatchObject({ status: "completed", completedItems: 3, retryCount: 2 });
    expect(done.items.map((i) => i.attempts)).toEqual([2, 2, 1]);
    expect(done.items[2].resultId).toBe(failed.items[2].resultId);
  });

  it("prevents duplicate claims, recovers interrupted work and selects unprocessed documents only", async () => {
    const { start, send, run, db, env } = setup();
    const batch = await start();
    const claim = () => claimBatchItem(env, alice, batch.id);
    const concurrent = await Promise.all([claim(), claim()]);
    expect(concurrent.filter(Boolean)).toHaveLength(1);
    const reservation = await reserveAnalysisQuota(db, alice);
    if (!reservation.allowed) throw new Error("Expected available quota");
    expect(await attachBatchReservation(env, concurrent.find(Boolean)!, reservation.reservationId)).toBe(true);
    await db.prepare("UPDATE lab_batch_items SET updated_at='2001-01-01' WHERE position=0").run();
    const interrupted = await run(batch.id);
    expect(interrupted.items[0].status).toBe("failed");
    expect(interrupted.items[1].status).toBe("completed");
    expect(await getAnalysisQuota(db, alice)).toMatchObject({ remaining: 9 });
    await send(retry, batch.id, {});
    const done = await run(batch.id);
    expect(done.status).toBe("completed");
    const id = done.items[0].resultId!;
    await db.prepare("UPDATE lab_analyses SET status='parsed' WHERE id=?").bind(id).run();
    const mode = { mode: "all_unprocessed_documents" };
    const pending = (await (await send(extract, "", mode)).json()).batchJob;
    expect(pending.sourceAnalysisIds).toEqual([id]);
    expect((await send(extract, "", mode)).status).toBe(400);
    expect((await run(pending.id)).status).toBe("completed");
  });

  it("recovers a committed result after an interrupted status write without running the analysis twice", async () => {
    const { start, run, db } = setup();
    const job = await start(1);
    const completed = await run(job.id);
    await db.prepare("UPDATE lab_batch_jobs SET status='running', completed_items=0").run();
    await db.prepare("UPDATE lab_batch_items SET status='running', updated_at='2001-01-01'").run();
    const recovered = await run(job.id);
    expect(recovered.status).toBe("completed");
    expect(recovered.items[0]).toMatchObject({ resultId: completed.items[0].resultId, attempts: 1 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_analyses").first("n")).toBe(1);
  });

  it("limits each run, supports cancellation and scopes cleanup and exports to one identity", async () => {
    const { start, run, send, db, env, objects } = setup();
    const { start: midnight } = analysisWindow();
    await db.prepare("INSERT INTO lab_analysis_rate_limits VALUES (?,?,?,9)")
      .bind(alice + ":day:" + midnight, alice, midnight).run();
    const batch = await start(2);
    const other = await start(1, "bob");
    expect(await run(batch.id)).toMatchObject({ completedItems: 1 });
    const limited = await send(processOne, batch.id, {});
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({
      code: "ANALYSIS_DAILY_QUOTA_EXCEEDED",
      quota: { limit: 10, remaining: 0, resetAt: "2026-07-18T23:00:00.000Z" },
    });
    expect(worker).toHaveBeenCalledTimes(1);
    const stopped = await (await send(cancel, batch.id, {})).json();
    expect(stopped.status).toBe("cancelled");
    expect(stopped.items.map((i: {status:string}) => i.status)).toEqual(["completed","cancelled"]);
    expect((await run(batch.id)).status).toBe("cancelled");
    expect((await send(retry, batch.id, {})).status).toBe(409);
    expect((await exportBatchData(env, alice)).batchItems).toHaveLength(2);
    expect([...objects.keys()].filter((key) => key.startsWith("batches/user-system%3Aalice/"))).toHaveLength(0);
    await deleteBatchData(env, alice);
    expect((await send(detail, batch.id)).status).toBe(404);
    expect((await send(detail, other.id, undefined, "bob")).status).toBe(200);
    await deleteBatchData(env, "user-system:bob");
    expect([...objects.keys()].filter((key) => key.startsWith("batches/"))).toHaveLength(0);
  });
});
