// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from "vitest";
import { requestExtraction, LocalFailure } from "../src/ai/localQueue";
vi.mock("../src/ai/localQueue", async importActual => ({
  ...await importActual<typeof import("../src/ai/localQueue")>(),
  requestExtraction: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(requestExtraction).mockReset().mockResolvedValue({
    title:"", aim:"", ocr:"", experiment:"Unknown / uncertain", measurements:[], chemicals:[],
  });
});
import { onRequest as direct } from "../functions/v1/[[path]]";
import { onRequest as prefixed } from "../functions/api/v1/[[path]]";
import { onRequestGet as download } from "../functions/api/exports/download";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { labDb } from "./helpers/labDb";

async function setup() {
  const db = labDb();
  const objects = new Map<string, Blob>();
  const bucket = {
    put: async (key: string, value: string | ArrayBuffer) => objects.set(key, new Blob([value])),
    get: async (key: string) => objects.get(key) || null,
    delete: async (keys: string | string[]) => { for (const key of [keys].flat()) objects.delete(key); },
  } as unknown as R2Bucket;
  const env = {
    LAB_DB: db, LAB_BUCKET: bucket, AI_PROVIDER: "heuristic", JWT_SECRET: crypto.randomUUID(),
 BILLING_ENFORCEMENT_MODE: "off",
  };
  const token = (id: string) => createSessionTokenForIdentity(env, { name: id, id:"user-system:"+id, provider:"user-system" });
  const alice = await token("alice");
  const bob = await token("bob");
  async function send(path: string, body?: object, auth = alice, method = body ? "POST" : "GET") {
    const headers = new Headers();
    if (auth) headers.set("Authorization", "Bearer " + auth);
    if (body && !(body instanceof FormData)) headers.set("Content-Type", "application/json");
    const request = new Request(new URL(path, "https://lab.example/"), {
      method, headers, body: body instanceof FormData ? body : JSON.stringify(body),
    });
    const handler = path.startsWith("/api/exports/download") ? download : path.startsWith("/api/v1") ? prefixed : direct;
    return handler({ request, env, params: { path: [] } } as unknown as Parameters<PagesFunction<ChemVaultLabBindings>>[0]);
  }
  async function upload(projectId: string, autoExtract = false) {
    const form = new FormData();
    form.append("project_id", projectId);
    form.append("file", new File(["time,signal\n1,2\n2,4\n"], "record.csv", { type: "text/csv" }));
    form.append("auto_parse", "true");
    form.append("auto_extract", String(autoExtract));
    const response = await send("/v1/documents", form);
    expect(response.status).toBe(201);
    return response.json();
  }
  return { db, send, bob, upload };
}

describe("Extract SDK paths with active Lab sessions", () => {
  it("accepts only a Lab bearer session and limits the dispatch table on both prefixes", async () => {
    const { send } = await setup();
    for (const base of ["/v1", "/api/v1"]) {
      for (const credentials of ["", "legacy-api-key"]) {
        const response = await send(base + "/projects", undefined, credentials);
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
      }
      for (const path of ["/auth/login", "/settings/api-keys", "/internal/lifecycle", "/projects/id%2Fextra", "/projects/id/nested"]) {
        expect((await send(base + path)).status).toBe(404);
      }
      expect((await send(base + "/projects", undefined, undefined, "DELETE")).status).toBe(405);
      expect((await send(base + "/documents/example/extract")).status).toBe(405);
      const projects = await send(base + "/projects");
      expect(projects.headers.get("cache-control")).toContain("no-store");
      expect(projects.headers.get("vary")).toBe("Authorization");
      expect((await projects.json())[0].id).toBe("lab-project-user-system-alice");
    }
  });

  it("sends explicit auto-extraction only to the private worker", async()=>{
    const {upload}=await setup();
    const result=await upload("lab-project-user-system-alice",true);
    expect(result.extraction_job_id).toBeTruthy();
    expect(requestExtraction).toHaveBeenCalledWith(expect.anything(),"user-system:alice",expect.anything());
    const another=await setup();
    vi.mocked(requestExtraction).mockRejectedValueOnce(new LocalFailure("LOCAL_AI_UNAVAILABLE"));
    const data=new FormData();
    data.set("file",new File(["reading"],"note.txt"));
    data.set("project_id","lab-project-user-system-alice");
    data.set("auto_extract","true");
    expect((await another.send("/v1/documents",data)).status).toBe(503);
  });

  it("handles project creation, multipart upload, job status, evidence, estimates and extraction without overwriting sources", async () => {
    const { send, bob, upload } = await setup();
    const project = await (await send("/api/v1/projects", { name: "Field notes" })).json();
    expect((await (await send("/v1/projects/" + project.id)).json()).name).toBe("Field notes");
    expect((await send("/v1/projects/" + project.id, undefined, bob)).status).toBe(404);
    const result = await upload(project.id);
    expect(requestExtraction).not.toHaveBeenCalled();
    expect(result).toMatchObject({ filename: "record.csv", extraction_job_id: null });
    const path = "/api/v1/documents/" + result.document_id;
    const listing = await (await send("/v1/documents?project_id=" + project.id)).json();
    expect(listing).toMatchObject([{ id: result.document_id, projectId: project.id }]);
    expect(listing[0].labAnalysis).toBeUndefined();
    expect((await send(path, undefined, bob)).status).toBe(404);
    expect((await (await send(path + "/status")).json()).latest_job.id).toBe(result.parse_job_id);
    expect((await send("/v1/jobs/" + result.parse_job_id)).status).toBe(200);
    expect((await (await send(path + "/chunks")).json()).length).toBeGreaterThan(0);
    expect((await (await send(path + "/estimate", {})).json()).selected_chunks).toBeGreaterThan(0);
    const extracted = await (await send(path + "/extract", { mode: "standard" })).json();
    expect(extracted.status).toBe("completed");
    expect(extracted.result_id).not.toBe(result.document_id);
    expect((await send("/v1/jobs/" + extracted.job_id, undefined, bob)).status).toBe(404);
    const job = await (await send("/v1/jobs/" + extracted.job_id)).json();
    expect(job.result_id).toBe(extracted.result_id);
    expect((await send("/v1/documents/" + extracted.result_id)).status).toBe(200);
    expect((await (await send("/v1/documents")).json()).length).toBe(2);
    expect((await send("/api/v1/usage")).status).toBe(200);
  });

  it("restricts records, search and export downloads to the owner and current approvals", async () => {
    const { send, upload, db, bob } = await setup();
    const project = (await (await send("/v1/projects")).json())[0];
    const { document_id: id } = await upload(project.id);
    const path = "/v1/documents/" + id + "/records";
    expect((await send(path, undefined, bob)).status).toBe(404);
    expect((await (await send(path)).json()).reactions).toHaveLength(0);
    expect((await (await send(path + "?include_unapproved=true")).json()).reactions.length).toBeGreaterThan(0);
    const recordId = id + ":reaction";
    const now = new Date().toISOString();
    const edits = {
      [recordId]: { recordType: "reaction", fields: { reactionName: "Calibration" }, warnings: [], rawData: {}, updatedAt: now },
    };
    const approvals = [{ itemId: recordId + ":review", status: "approved", updatedAt: now }];
    await db.prepare(`UPDATE lab_analyses SET analysis_json=json_set(analysis_json,
      '$.normalized_records', json(?), '$.review_history', json(?)) WHERE id=?`)
      .bind(JSON.stringify(edits), JSON.stringify(approvals), id).run();
    expect((await (await send(path)).json()).reactions).toHaveLength(1);
    expect(await (await send("/v1/records/reactions")).json()).toMatchObject([{ document_id: id }]);
    expect(await (await send("/api/v1/search?q=Calibration")).json()).toMatchObject({ result_count: 1 });
    expect((await (await send("/v1/search?q=Calibration", undefined, bob)).json()).result_count).toBe(0);
    const descriptor = await (await send("/api/v1/exports", { projectId: project.id, exportFormat: "json" })).json();
    const entry = "/v1/exports/" + descriptor.id;
    expect((await send(entry, undefined, bob)).status).toBe(404);
    expect((await send(entry)).status).toBe(200);
    expect((await (await send("/v1/exports")).json()).length).toBe(3);
    const link = await (await send(entry + "/download")).json();
    expect(link.export_id).toBe(descriptor.id);
    expect((await send(link.download_url, undefined, bob)).status).toBe(404);
    expect((await (await send(link.download_url)).json()).reactions).toHaveLength(1);
    expect((await send("/v1/exports", { projectId: project.id, includeUnapproved: true })).status).toBe(400);
  });
});
