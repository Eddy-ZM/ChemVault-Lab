// @vitest-environment node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toReviewItems } from "../src/api/reviewItems";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { getPersistedAnalysis, listPersistedHistory, readAnalysisSources } from "../src/storage/serverStore";
import { labAnalysisSchema } from "../src/schemas/labSchema";

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const source = Buffer.from("trial,a\n1,0.5\n");
const storageKey = "documents/p1/d1/data.csv";
const created_at = "2026-05-04T12:34:56+00:00";
const timestamps = { created_at, updated_at: created_at };
const owner = "user-system:user_42";
const localOwner = "owner-" + sha256(owner);
const temp = resolve(tmpdir());
let root: string;
let target: string;
let objects: string;

function fixture() {
  // The service emits snake_case SQLAlchemy rows and camelCase collection names.
  const data = {
    contentIncluded: false,
    user: { id: "u1", email: "owner@example.invalid" },
    projects: [
      { id: "p1", user_id: "u1", workspace_id: null as string | null, name: "Solubility", ...timestamps },
      { id: "p2", user_id: "u1", workspace_id: null as string | null, name: "Empty", ...timestamps },
    ],
    documents: [{
      id: "d1", project_id: "p1", original_filename: "实验数据.csv", filename: "data.csv",
      file_type: "csv", mime_type: "text/csv", storage_key: storageKey, file_size_bytes: source.length,
      status: "review_ready", ...timestamps,
    }],
    objectInventory: [{ type: "document", id: "d1", storageKey, sizeBytes: source.length }],
    extractionJobs: [{ id: "j1", document_id: "d1", status: "review_ready", ...timestamps }],
    extractionRuns: [{ id: "r1", job_id: "j1", model_name: "legacy", selected_chunk_ids: ["chunk1"], created_at }],
    documentPages: [{ id: "page1", document_id: "d1", text: "evidence", image_key: null as string | null }],
    documentBlocks: [{ id: "block1", document_id: "d1", text: "original block" }],
    documentChunks: [{ id: "chunk1", document_id: "d1", text: "original chunk" }],
    chemicalEntities: [{ id: "c1", document_id: "d1", name: "water", formula: "H2O", role: "solvent" }],
    reactions: [{ id: "rx1", document_id: "d1", reaction_name: "Hydration", conditions: { time: "5 min" } }],
    measurements: [{ id: "m1", document_id: "d1", measurement_type: "mass", raw_value: "0.50", raw_unit: "g" }],
    reviewItems: [{
      id: "rev1", document_id: "d1", record_type: "measurement", record_id: "m1",
      status: "approved", evidence: { quote: "0.50 g" }, ...timestamps,
    }],
    workspaces: [], workspaceMemberships: [], userAiSettings: [], apiKeys: [{ masked_key: "EXCLUDED" }],
    apiRequestLogs: [], usage: [], batchJobs: [], subscriptions: [], billingEvents: [],
    auditLogs: [], contactMessages: [], webhookEndpoints: [],
  };
  const envelope = { ok: true, service: "extract", requestId: "job_1", data };
  const mapping = {
    verified: true, requestId: "job_1", extractUserId: "u1", labOwnerId: owner, email: data.user.email,
    objectSha256: { [storageKey]: sha256(source) },
  };
  return { envelope, data, mapping };
}

function invoke(input = fixture(), apply = false) {
  const json = JSON.stringify(input.envelope);
  const mapping = { ...input.mapping, exportSha256: sha256(json) };
  writeFileSync(join(root, "lifecycle.json"), json);
  writeFileSync(join(root, "mapping.json"), JSON.stringify(mapping));
  const result = spawnSync(process.execPath, [
    "scripts/extract-migration.mjs", "--export", join(root, "lifecycle.json"),
    "--mapping", join(root, "mapping.json"), "--objects", objects, "--target", target,
    ...(apply ? ["--apply-local"] : []),
  ], { encoding: "utf8" });
  const report = JSON.parse(result.stdout || "null");
  expect(report, result.stderr).toBeTruthy();
  expect(result.status).toBe(report.status === "blocked" ? 1 : 0);
  expect(result.stdout + result.stderr).not.toContain(input.data.user.email);
  return report;
}

// Adapt the isolated database and files to the Lab reader interfaces.
function bindings(db: DatabaseSync): ChemVaultLabBindings {
  return {
    LAB_DB: {
      prepare: (sql: string) => ({
        bind: (...args: string[]) => ({
          first: async () => db.prepare(sql).get(...args) ?? null,
          all: async () => ({ results: db.prepare(sql).all(...args) }),
        }),
      }),
    },
    LAB_BUCKET: {
      get: async (key: string) => {
        const prefix = "analyses/" + owner + "/";
        expect(key.startsWith(prefix)).toBe(true);
        const bytes = readFileSync(join(target, "objects", "analyses", localOwner, key.slice(prefix.length)));
        return { size: bytes.length, text: async () => bytes.toString(), arrayBuffer: async () => Uint8Array.from(bytes).buffer };
      },
    },
  } as unknown as ChemVaultLabBindings;
}

describe("offline Extract recovery", () => {
  beforeEach(() => {
    root = mkdtempSync(join(temp, "lab-recovery-"));
    target = join(root, "snapshot");
    objects = join(root, "objects");
    mkdirSync(dirname(join(objects, storageKey)), { recursive: true });
    writeFileSync(join(objects, storageKey), source);
  });

  afterEach(() => {
    if (dirname(root) === temp && root.startsWith(join(temp, "lab-recovery-"))) rmSync(root, { recursive: true });
  });

  it("preflights without writes, imports personal projects and reopens them through Lab storage", async () => {
    const input = fixture();
    expect(invoke(input)).toEqual({
      status: "preflight", counts: { projects: 2, documents: 1, objects: 4 }, excluded: { apiKeys: 1 },
      evidence: { extractionJobs: 1, extractionRuns: 1, measurements: 1, reactions: 1,
        chemicalEntities: 1, reviewItems: 1, documentPages: 1, documentChunks: 1, documentBlocks: 1 },
    });
    expect(existsSync(target)).toBe(false);
    expect(invoke(input, true).status).toBe("created_and_verified");
    expect(invoke(input, true).status).toBe("verified");

    const db = new DatabaseSync(join(target, "lab.sqlite"), { readOnly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM lab_projects").get()?.n).toBe(2);
      expect(db.prepare("SELECT * FROM lab_projects WHERE id='p1'").get()).toEqual({
        id: "p1", name: "Solubility", owner_id: owner, workspace_id: "lab-workspace-user-system-user_42", ...timestamps,
      });
      expect(db.prepare("SELECT * FROM lab_project_analyses").all()).toEqual([
        { owner_id: owner, analysis_id: "extract-d1", project_id: "p1" },
      ]);
      const env = bindings(db);
      const prefix = "analyses/user-system:user_42/extract-d1/";
      expect(db.prepare("SELECT storage_key FROM lab_files").get()?.storage_key).toBe(prefix + "source-files/d1");
      expect(db.prepare("SELECT owner_id FROM lab_analyses").get()?.owner_id).toBe(owner);
      expect(await getPersistedAnalysis(env, "extract-d1", "user_42")).toBeNull();
      const stored = await getPersistedAnalysis(env, "extract-d1", owner);
      expect(stored).not.toBeNull();
      const analysis = labAnalysisSchema.parse(stored!.analysis);
      expect(analysis.reaction_table[0]).toMatchObject({ chemical_name: "water", mass: null });
      expect(analysis.raw_data.tables[0].rows[0]).toMatchObject({ Value: "0.50", Unit: "g" });
      expect(stored!.analysis).toMatchObject({
        extract_origin: {
          project: input.data.projects[0], document: input.data.documents[0], sourceSha256: sha256(source),
          documentPages: input.data.documentPages, documentChunks: input.data.documentChunks,
          documentBlocks: input.data.documentBlocks, extractionJobs: input.data.extractionJobs,
          extractionRuns: input.data.extractionRuns, measurements: input.data.measurements,
          reactions: input.data.reactions, reviewItems: input.data.reviewItems,
        },
      });
      expect(JSON.stringify(stored)).not.toContain("EXCLUDED");
      const history = await listPersistedHistory(env, owner);
      expect(history).toMatchObject([{
        id: "extract-d1", status: "review_ready", projectId: "p1", sources: [{ name: "实验数据.csv", size: source.length }],
      }]);
      const reviews = toReviewItems(history[0]);
      expect(reviews).toMatchObject([{ id: "rev1", status: "approved", evidence: { quote: "0.50 g" } }]);
      const [file] = await readAnalysisSources(env, owner, "extract-d1");
      expect(file.name).toBe("实验数据.csv");
      expect(file.type).toBe("text/csv");
      expect(Buffer.from(await file.arrayBuffer())).toEqual(source);
      expect(await getPersistedAnalysis(env, "extract-d1", "other")).toBeNull();
      expect(await readAnalysisSources(env, "other", "extract-d1")).toEqual([]);
    } finally {
      db.close();
    }
  }, 15_000);

  const cases: [string, (input: ReturnType<typeof fixture>) => void][] = [
    ["unverified_owner_or_export", ({ mapping }) => { mapping.labOwnerId = "user_42"; }],
    ["unverified_owner_or_export", ({ mapping }) => { mapping.labOwnerId = "user-system:"; }],
    ["unverified_owner_or_export", ({ mapping }) => { mapping.labOwnerId = "user-system:../another"; }],
    ["unverified_owner_or_export", ({ mapping }) => { mapping.labOwnerId = "user-system:foo\\other"; }],
    ["unverified_owner_or_export", ({ mapping }) => { mapping.extractUserId = "different"; }],
    ["shared_or_unknown_owner", ({ data }) => { data.projects[1].workspace_id = "team"; }],
    ["shared_or_unknown_owner", ({ data }) => { data.projects[0].user_id = "another"; }],
    ["invalid_or_duplicate_id", ({ data }) => { data.documents.push(data.documents[0]); }],
    ["orphan_record", ({ data }) => { data.measurements[0].document_id = "unknown"; }],
    ["unresolved_review", ({ data }) => { data.reviewItems[0].record_id = "other"; }],
    ["unresolved_chunk", ({ data }) => { data.extractionRuns[0].selected_chunk_ids = ["foreign"]; }],
    ["sensitive_evidence", ({ data }) => { Object.assign(data.extractionRuns[0], { key_hash: "blocked" }); }],
    ["unknown_collection", ({ data }) => { Object.assign(data, { otherRecords: [] }); }],
    ["unlisted_page_image", ({ data }) => { data.documentPages[0].image_key = "page.png"; }],
    ["open_extraction", ({ data }) => { data.extractionJobs[0].status = "validating"; }],
    ["inventory_mismatch", ({ data }) => { data.objectInventory[0].sizeBytes++; }],
    ["inventory_mismatch", ({ data }) => { data.documents[0].storage_key = "../outside"; }],
    ["missing_source", () => rmSync(join(objects, storageKey))],
    ["unlisted_source", () => writeFileSync(join(objects, "extra.txt"), "unknown")],
    ["source_digest_mismatch", () => writeFileSync(join(objects, storageKey), Buffer.alloc(source.length))],
  ];
  it.each(cases)("blocks an unsafe or incomplete export (%s) without partial writes", (reason, change) => {
    const input = fixture();
    change(input);
    expect(invoke(input, true)).toEqual({ status: "blocked", reason });
    expect(existsSync(target)).toBe(false);
  });

  it("never overwrites existing files or repairs changed snapshots in place", () => {
    mkdirSync(target);
    writeFileSync(join(target, "sentinel"), "keep");
    expect(invoke(fixture(), true).reason).toBe("target_conflict");
    expect(readFileSync(join(target, "sentinel"), "utf8")).toBe("keep");
    target = join(root, "isolated");
    expect(invoke(fixture(), true).status).toBe("created_and_verified");
    const path = join(target, "objects", "analyses", localOwner, "extract-d1", "source-files", "d1");
    writeFileSync(path, "changed");
    expect(invoke(fixture(), true).reason).toBe("object_verification_failed");
    expect(readFileSync(path, "utf8")).toBe("changed");
  }, 15_000);

  it("detects changed ownership on readback", () => {
    expect(invoke(fixture(), true).status).toBe("created_and_verified");
    const db = new DatabaseSync(join(target, "lab.sqlite"));
    try {
      db.exec("UPDATE lab_files SET owner_id='other'");
    } finally {
      db.close();
    }
    expect(invoke().reason).toBe("row_verification_failed");
  });
});
