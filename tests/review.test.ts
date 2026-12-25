// @vitest-environment node
import ExcelJS from "exceljs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onRequestGet as download } from "../functions/api/download/[id]/[format]";
import { onRequestGet as allReviews } from "../functions/api/review-items/index";
import { onRequestGet as documentReviews } from "../functions/api/documents/[id]/review-items/index";
import { onRequestGet as readReview, onRequestPatch as patchReview } from "../functions/api/review-items/[id]/index";
import { onRequestPost as normalize } from "../functions/api/documents/[id]/normalize/index";
import { onRequestPost as renormalize } from "../functions/api/records/[type]/[id]/renormalize/index";
import { onRequestGet as extractions } from "../functions/api/documents/[id]/extractions/index";
import { toSearchResponse } from "../src/api/extractCompat";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { deletePersistedAnalysis, exportPersistedUserData, listPersistedHistory } from "../src/storage/serverStore";
import { labDb } from "./helpers/labDb";

function analysis() {
  return {
    experiment_summary: {
      experiment_title: "Standards", experiment_type: "Other", detected_reaction: "Reference", reaction_confidence: "high",
      aim: "Compare values", date: "", course: "", operator: "", source_files: ["source.csv"], overall_confidence: "high", notes: [],
    },
    reaction_table: [{
      role: "solvent", chemical_name: "EtOH", formula: "C2 H6 O", cas_number: "", molecular_weight: null, mass: null,
      mass_unit: "", volume: 5, volume_unit: "ml", density: null, density_unit: "", concentration: null, concentration_unit: "",
      moles: null, equivalents: null, hazards: [], notes: "", source_reference: "source.csv",
    }],
    procedure_timeline: [{
      step_number: 1, operation: "Check", materials: [], quantity: "", temperature: "20 deg C", time: "2 hours",
      observation: "", source_reference: "source.csv", confidence: "high",
    }],
    raw_data: { data_type: "NMR", tables: [{
      table_name: "proton nmr", columns: ["Sample", "Value", "Unit"], rows: [{ Sample: "A", Value: 0, Unit: "ppm" }],
      source_reference: "source.csv",
    }] },
    calculations: [{
      name: "Yield", formula: "", inputs: {}, result: 87, unit: "percent", calculation_status: "extracted",
      source_data: "source.csv", confidence: "high", notes: "",
    }],
    observations: [],
    missing_data: [{ item: "Date", why_it_matters: "Traceability", suggested_user_check: "See notebook", severity: "medium" }],
    warnings: [{ type: "quality", message: "Check readings", severity: "high" }],
  };
}

let env: ChemVaultLabBindings;
async function call(route: PagesFunction<ChemVaultLabBindings>, method: string, id: string, body?: unknown, subject = "owner", type = "") {
  const token = subject && await createSessionTokenForIdentity(env, { id: subject, name: subject });
  const request = new Request("https://lab.test/api", {
    method, headers: { Authorization: token ? "Bearer " + token : "" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return route({ request, params: { id: encodeURIComponent(id), type, format: type }, env } as Parameters<typeof route>[0]);
}

const patch = (id: string, body: unknown, subject = "owner") => call(patchReview, "PATCH", id, body, subject);

beforeEach(async () => {
  env = { LAB_DB: labDb(), JWT_SECRET: "unit-tests-only", ANALYTICS_HASH_SALT: "test-salt" };
  await env.LAB_DB!.prepare(
    `INSERT INTO lab_analyses (id,owner_id,created_at,experiment_title,experiment_type,file_count,status,excel_filename,analysis_json,markdown)
     VALUES ('doc','owner','2026-01-01T00:00:00.000Z','Standards','Other',1,'complete','records.xlsx',?,'old')`,
  ).bind(JSON.stringify(analysis())).run();
});

describe("Extract review migration", () => {
  it("persists corrections, approvals, rejection and reopening with stable IDs and owner isolation", async () => {
    const id = "doc:missing:0";
    expect((await patch(id, { status: "approved" }, "")).status).toBe(401);
    expect((await patch(id, { status: "approved" }, "other")).status).toBe(404);
    expect((await call(readReview, "GET", id, undefined, "other")).status).toBe(404);
    expect((await patch("doc:warning:8", { status: "approved" })).status).toBe(404);
    for (const invalid of [{}, { status: "unknown" }, { status: "corrected" }, { extractedData: [] }, { status: "approved", ownerId: "owner" }]) {
      expect((await patch(id, invalid)).status).toBe(400);
    }
    expect((await patch(id, { extractedData: { correction: "1 Jan" }, reason: "Notebook" })).status).toBe(200);
    expect((await patch(id, { expectedRevision: 0, status: "approved" })).status).toBe(409);
    expect((await patch(id, { expectedRevision: 1, status: "approved" })).status).toBe(200);
    await patch("doc:warning:0", { status: "rejected" });
    for (const route of [allReviews, documentReviews]) {
      const items = await (await call(route, "GET", "doc")).json();
      expect(items).toMatchObject([
        { id, revision: 2, status: "approved", extractedData: { correction: "1 Jan" }, history: [{ status: "corrected" }, { status: "approved" }] },
        { status: "rejected" },
      ]);
    }
    expect((await patch(id, { status: "needs_review" })).status).toBe(200);
    const eventData = await env.LAB_DB!.prepare("SELECT event_name, properties_json FROM lab_product_events").all();
    expect(eventData.results).toHaveLength(2);
    expect(JSON.stringify(eventData.results)).not.toContain("Notebook");
    expect(JSON.stringify(await exportPersistedUserData(env, "owner"))).toContain("Notebook");
    await deletePersistedAnalysis(env, "doc", "owner");
    expect((await call(readReview, "GET", id)).status).toBe(404);
  });

  it("normalizes scientific records, reuses corrections, and never rewrites source data", async () => {
    expect((await call(normalize, "POST", "doc", {}, "other")).status).toBe(404);
    const response = await call(normalize, "POST", "doc");
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ updatedRecords: 4, pendingReviews: 6, revision: 1 });
    const row = await (await call(extractions, "GET", "doc")).json();
    expect(row.chemicalEntities[0]).toMatchObject({ normalizedName: "ethanol", normalizedFormula: "C2H6O", normalizedAmount: "5", normalizedUnit: "mL" });
    expect(row.reactions[0]).toMatchObject({ normalizedTemperature: "20 °C", normalizedTime: "2 h", normalizedYieldValue: "87", normalizedYieldUnit: "%" });
    expect(row.measurements[0]).toMatchObject({ normalizedMeasurementType: "1H NMR", normalizedValue: "0", normalizedUnit: "ppm" });
    expect((await call(renormalize, "POST", "doc:chemical:0", {}, "owner", "measurement")).status).toBe(404);
    expect((await call(renormalize, "POST", "doc:chemical:0", {}, "other", "chemical")).status).toBe(404);
    expect((await call(renormalize, "POST", "doc:chemical:0", { rawData: { invalid: true } }, "owner", "chemical")).status).toBe(400);
    expect((await call(renormalize, "POST", "doc:chemical:0", { rawData: { name: "MeOH" } }, "owner", "chemical")).status).toBe(200);
    expect((await patch("doc:chemical:0:review", { status: "approved" })).status).toBe(200);
    expect((await call(normalize, "POST", "doc", { expectedRevision: 1 })).status).toBe(409);
    expect((await call(normalize, "POST", "doc")).status).toBe(201);
    expect((await patch("doc:measurement:0:0:review", { status: "corrected", extractedData: { value: "4.5" } })).status).toBe(200);
    const saved = await (await call(extractions, "GET", "doc")).json();
    expect(saved.chemicalEntities[0]).toMatchObject({ rawName: "EtOH", normalizedName: "methanol", reviewStatus: "approved" });
    expect(saved.measurements[0]).toMatchObject({ normalizedValue: "4.5", reviewStatus: "corrected" });
    const records = await listPersistedHistory(env, "owner");
    expect(records[0].analysis.reaction_table[0].chemical_name).toBe("EtOH");
    expect(toSearchResponse(records, "methanol").records[0]).toMatchObject({ label: "methanol", reviewStatus: "approved" });
  });

  it("serves fresh JSON, Markdown, LaTeX and XLSX reports despite cached R2 originals", async () => {
    await call(normalize, "POST", "doc");
    await patch("doc:warning:0", { status: "approved", reason: "Checked source" });
    const get = vi.fn();
    env.LAB_BUCKET = { get } as unknown as R2Bucket;
    await env.LAB_DB!.prepare("UPDATE lab_analyses SET artifact_keys_json = ?")
      .bind(JSON.stringify({ markdown: "old", latex: "old", xlsx: "old" })).run();
    for (const type of ["markdown", "latex", "json"]) {
      const text = await (await call(download, "GET", "doc", undefined, "owner", type)).text();
      expect(text).toContain("Checked source");
      expect(text).toContain("ethanol");
    }
    const workbook = new ExcelJS.Workbook();
    const data = await (await call(download, "GET", "doc", undefined, "owner", "xlsx")).arrayBuffer();
    await workbook.xlsx.load(data);
    const sheet = workbook.getWorksheet("Normalization and Review");
    expect(JSON.stringify(sheet?.getSheetValues())).toContain("Checked source");
    expect(get).not.toHaveBeenCalled();
  });

  it("restores imported IDs, previous decisions and multiple reactions", async () => {
    const old = {
      ...analysis(), missing_data: [], warnings: [], calculations: [],
      extract_origin: {
        chemicalEntities: [{ id: "chemical-1", name: "ethanol", raw_name: "EtOH", amount: "5", unit: "ml" }],
        reactions: [{ id: "reaction-1", reaction_name: "First" }, { id: "reaction-2", reaction_name: "Second" }],
        measurements: [{ id: "measurement-1", measurement_type: "proton NMR", value_numeric: 0, unit: "ppm" }],
        reviewItems: [{ id: "review-1", record_type: "chemical_entity", record_id: "chemical-1", status: "approved",
          issue_type: "verification", message: "Original name", created_at: "2025-01-01", updated_at: "2025-01-02" }],
      },
    };
    await env.LAB_DB!.prepare("UPDATE lab_analyses SET analysis_json = ?").bind(JSON.stringify(old)).run();
    const initial = await (await call(extractions, "GET", "doc")).json();
    expect(initial.chemicalEntities[0]).toMatchObject({ id: "chemical-1", reviewStatus: "approved" });
    expect(initial.measurements[0]).toMatchObject({ id: "measurement-1", rawValue: "0", rawUnit: "ppm" });
    expect((await patch("review-1", { status: "approved" }, "")).status).toBe(401);
    expect(initial.reactions).toMatchObject([{ reactionName: "First" }, { reactionName: "Second" }]);
    expect((await patch("review-1", { status: "rejected" }, "other")).status).toBe(404);
    expect((await patch("review-1", { extractedData: { name: "MeOH" } })).status).toBe(200);
    expect((await patch("review-1", { status: "rejected" })).status).toBe(200);
    expect((await call(normalize, "POST", "doc")).status).toBe(201);
    const updated = await (await call(readReview, "GET", "review-1")).json();
    expect(updated.history).toMatchObject([{ status: "approved" }, { status: "corrected" }, { status: "rejected" }]);
    expect(updated.normalizedFields).toMatchObject({ normalizedName: "methanol" });
    expect((await patch("reaction-1:review", { status: "approved" })).status).toBe(200);
    expect((await call(renormalize, "POST", "reaction-1", {}, "owner", "reaction")).status).toBe(200);
  });
});
