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
import { labDb } from "./helpers/labDb";
import { onRequestPost as createSpace, onRequestGet as spaces } from "../functions/api/workspaces";
import { onRequestGet as space, onRequestDelete as removeSpace } from "../functions/api/workspaces/[id]";
import { onRequestPost as createProject, onRequestGet as projects } from "../functions/api/projects";
import { onRequestGet as search } from "../functions/api/search";
import { onRequestGet as docs } from "../functions/api/documents";
import { onRequestPatch as move } from "../functions/api/documents/[id]";
import { onRequestGet as source } from "../functions/api/documents/[id]/sources/[index]";
import { onRequestGet as chunks } from "../functions/api/documents/[id]/chunks";
import { onRequestGet as tables } from "../functions/api/documents/[id]/tables";
import { onRequestGet as pages } from "../functions/api/documents/[id]/pages";
import { onRequestPost as rerun } from "../functions/api/documents/[id]/extract-ai";
import { onRequestPost as estimate } from "../functions/api/documents/[id]/estimate-ai-cost";
import { onRequestPost as upload } from "../functions/api/documents/upload";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { deleteAllPersistedUserData, exportPersistedUserData, readAnalysisSources } from "../src/storage/serverStore";

function setup() {
  const objects = new Map<string, Blob>();
  const bucket = {
    put: async (key: string, value: ArrayBuffer | string) => objects.set(key, new Blob([value])),
    get: async (key: string) => objects.get(key) || null,
    delete: async (keys: string | string[]) => {
      for (const key of [keys].flat()) objects.delete(key);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
      truncated: false,
    }),
  } as unknown as R2Bucket;
  const db = labDb();
  const env: ChemVaultLabBindings = {
    LAB_DB: db,
    LAB_BUCKET: bucket,
    AI_PROVIDER: "heuristic",
    JWT_SECRET: crypto.randomUUID(),
    BILLING_ENFORCEMENT_MODE: "off",

  };

  async function send(
    handler: PagesFunction<ChemVaultLabBindings>,
    options: {
      id?: string;
      body?: object;
      owner?: string;
      method?: string;
      query?: string;
      index?: number;
    } = {},
  ) {
    const { id = "", owner = "user-system:alice", body, method = body ? "POST" : "GET", query = "", index = 0 } = options;
    const headers = new Headers();
    if (owner)
      headers.set("Authorization", "Bearer " + (await createSessionTokenForIdentity(env, { id: owner, name: owner, provider:"user-system" })));
    const request = new Request("https://lab.example/api/" + query, {
      method,
      headers,
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
    return handler({ request, env, params: { id, index: String(index) } } as Parameters<typeof handler>[0]);
  }
  async function create() {
    const ws = await (await send(createSpace, { body: { name: "Class A" } })).json();
    const res = await send(createProject, { body: { name: "Assignment", workspaceId: ws.id, ownerId: "user-system:bob" } });
    expect(res.status).toBe(201);
    return await res.json();
  }
  function form(projectId: string, values = ["first", "other"]) {
    const data = new FormData();
    data.set("metadata", JSON.stringify({ generateExcel: false }));
    data.set("projectId", projectId);
    values.forEach((text) => data.append("files", new File([text], "实验.md", { type: "text/markdown" })));
    return data;
  }
  return { send, create, form, db, objects, env };
}

describe("Extract projects and evidence", () => {
  it("persists named workspaces, validates ownership and leaves populated workspaces intact", async () => {
    const { send, create, form } = setup();
    expect((await send(createSpace, { body: { name: "   " } })).status).toBe(400);
    const project = await create();
    expect(project.userId).toBe("user-system:alice");
    expect(await (await send(spaces)).json()).toHaveLength(2);
    expect(await (await send(space, { id: project.workspaceId })).json()).toMatchObject({
      name: "Class A",
      projects: [project],
    });
    expect((await send(removeSpace, { id: project.workspaceId, method: "DELETE" })).status).toBe(409);
    expect((await send(space, { id: project.workspaceId, owner: "user-system:bob" })).status).toBe(404);
    expect((await send(projects, { owner: "" })).status).toBe(401);
    expect(await (await send(projects, { owner: "user-system:bob" })).json()).toHaveLength(1);
    expect(
      (await send(createProject, { body: { name: "unrelated", workspaceId: project.workspaceId }, owner: "user-system:bob" }))
        .status,
    ).toBe(404);
    expect((await send(upload, { body: form(project.id), owner: "user-system:bob" })).status).toBe(404);
  });
  it("tracks duplicate Unicode originals, evidence, full text and actual rerun jobs per owner", async () => {
    const { send, create, form, env, objects } = setup();
    const project = await create();
    const res = await send(upload, { body: form(project.id) });
    expect(res.status).toBe(201);
    const { document } = await res.json();
    const id = document.id;
    expect(document).toMatchObject({ projectId: project.id, originalFilename: "实验.md", fileSizeBytes: 10 });
    expect(await (await send(docs, { query: "?projectId=" + project.id })).json()).toHaveLength(1);
    expect(await (await send(source, { id, index: 0 })).text()).toBe("first");
    expect(await (await send(source, { id, index: 1 })).text()).toBe("other");
    expect((await send(source, { id, owner: "user-system:bob" })).status).toBe(404);
    expect(await (await send(chunks, { id })).json()).toMatchObject([{ text: "first" }, { text: "other" }]);
    expect(await (await send(pages, { id })).json()).toHaveLength(2);
    expect(await (await send(tables, { id })).json()).toEqual([]);
    expect(await (await send(estimate, { id, method: "POST" })).json()).toMatchObject({
      selectedChunks: 2,
      estimatedCostUsd: null,
    });
    expect(await (await send(search, { query: "?q=other" })).json()).toMatchObject({ chunks: [{ text: "other" }] });
    expect(await (await send(search, { query: "?q=other", owner: "user-system:bob" })).json()).toMatchObject({ chunks: [] });
    expect((await send(move, { id, method: "PATCH", body: { projectId: "lab-project-user-system-bob" } })).status).toBe(404);
    expect((await send(move, { id, method: "PATCH", body: { projectId: "lab-project-user-system-alice" } })).status).toBe(200);
    expect(await (await send(docs, { query: "?projectId=" + project.id })).json()).toHaveLength(0);
    const retry = await send(rerun, { id, method: "POST" });
    expect(retry.status).toBe(202);
    expect((await retry.json()).job.status).toBe("queued");
    const data = await exportPersistedUserData(env, "user-system:alice");
    expect(data.batchItems).toHaveLength(1);
    expect(data.files.map((file) => file.storageKey).every(Boolean)).toBe(true);
    expect(data.projects).toHaveLength(1);
    await deleteAllPersistedUserData(env, "user-system:bob");
    expect(objects.size).toBeGreaterThan(0);
    await deleteAllPersistedUserData(env, "user-system:alice");
    expect(objects.size).toBe(0);
    expect((await exportPersistedUserData(env, "user-system:alice")).projects).toHaveLength(0);
  });
  it("refuses a cloud fallback and refunds failed migrated uploads",async()=>{
    const {send,form,env,db}=setup();
    env.AI_PROVIDER="deepseek";
    vi.mocked(requestExtraction).mockRejectedValueOnce(new LocalFailure("LOCAL_AI_UNAVAILABLE"));
    const response=await send(upload,{body:form("",["example text"])});
    expect(response.status).toBe(503);
    expect(requestExtraction).toHaveBeenCalledWith(expect.anything(),"user-system:alice",expect.anything());
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_analysis_rate_limits WHERE id LIKE 'analysis-reservation:%'").first()).toEqual({n:0});
    expect(await db.prepare("SELECT COUNT(*) AS n FROM lab_analyses").first()).toEqual({n:0});
  });
  it("recovers empty legacy keys only with the correct owner, prefix and byte length", async () => {
    const { send, form, db, objects, env } = setup();
    const {
      document: { id },
    } = await (await send(upload, { body: form("", ["abcd"]) })).json();
    const key = [...objects.keys()].find((k) => k.includes("/source-files/"))!;
    objects.set(key.split("/0000-")[0] + "/_.md", objects.get(key)!);
    objects.delete(key);
    await db.prepare("UPDATE lab_files SET storage_key=''").run();
    expect(await readAnalysisSources(env, "user-system:bob", id)).toHaveLength(0);
    const files = await readAnalysisSources(env, "user-system:alice", id);
    expect(await files[0].text()).toBe("abcd");
    await db.prepare("UPDATE lab_files SET file_size=20").run();
    expect(await readAnalysisSources(env, "user-system:alice", id)).toHaveLength(0);
  });
});
