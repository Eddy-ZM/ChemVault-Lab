// @vitest-environment node
import ExcelJS from "exceljs";
import Papa from "papaparse";
import { describe, expect, it } from "vitest";
import { onRequestGet as list, onRequestPost as create } from "../functions/api/exports";
import { onRequestGet as download } from "../functions/api/exports/download";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { labDb } from "./helpers/labDb";

const name = '  =example,"label"\nsecond line';
const createdAt = "2026-01-01T00:00:00Z";

function analysis() {
  const approval = (record_id: string, record_type: string, status: string) => ({
    id: record_id + status, record_id, record_type, status, created_at: createdAt, updated_at: createdAt,
  });
  return {
    experiment_summary: { detected_reaction: "Report", notes: [], reaction_confidence: "high" },
    reaction_table: [{ role: "sample", chemical_name: name, mass: null, volume: null, moles: null }],
    raw_data: { tables: [{ table_name: "Reading", rows: [{ Sample: "X" }] }] },
    warnings: [], calculations: [], procedure_timeline: [], missing_data: [],
    extract_origin: {
      chemicalEntities: [{ id: "chemical-a", raw_name: name }],
      reactions: [{ id: "r1" }, { id: "r2" }, { id: "r3" }, { id: "chemical-a" }],
      measurements: [{ id: "m1", normalized_value: 0, raw_value: 9 }],
      reviewItems: [
        approval("chemical-a", "chemical_entity", "approved"),
        approval("r1", "reaction", "approved"),
        approval("r2", "reaction", "approved"),
        approval("r2", "reaction", "rejected"),
        approval("m1", "measurement", "approved"),
      ],
    },
  };
}

async function setup() {
  const db = labDb();
  const env = { LAB_DB: db, JWT_SECRET: crypto.randomUUID() };
  await db.prepare("INSERT INTO lab_projects VALUES ('p','alice','w','Project','now','now')").run();
  for (const [id, owner] of [["doc", "alice"], ["other", "alice"], ["private", "bob"]]) {
    await db.prepare("INSERT INTO lab_analyses VALUES (?, ?, ?, 'Lab', 'Other', 1, 'complete', 'results.xlsx', ?, '', '{}')")
      .bind(id, owner, createdAt, JSON.stringify(analysis())).run();
  }
  await db.prepare("INSERT INTO lab_project_analyses VALUES ('doc', 'alice', 'p')").run();
  async function send(
    endpoint: PagesFunction<ChemVaultLabBindings>, body?: object, path = "/api/exports", owner = "alice",
  ) {
    const headers = new Headers();
    if (owner) headers.set("Authorization", "Bearer " + await createSessionTokenForIdentity(env, { id: owner, name: owner }));
    const request = new Request(new URL(path, "https://lab.example/"), {
      headers, method: body ? "POST" : "GET", body: JSON.stringify(body),
    });
    return endpoint({ request, env } as Parameters<typeof endpoint>[0]);
  }
  async function link(exportFormat: string) {
    const response = await send(create, { projectId: "p", exportFormat });
    expect(response.status).toBe(201);
    return (await response.json()).downloadUrl;
  }
  return { db, send, link };
}

describe("Extract approved project exports", () => {
  it("returns stable links after reload, rechecks access and uses current approvals at download", async () => {
    const { send, link, db } = await setup();
    const url = await link("json");
    const catalogue = await (await send(list, undefined, "/api/exports?projectId=p")).json();
    expect(catalogue.map((entry: {downloadUrl: string}) => entry.downloadUrl)).toContain(url);
    expect((await send(download, undefined, url, "")).status).toBe(401);
    expect((await send(download, undefined, url, "bob")).status).toBe(404);
    const file = await send(download, undefined, url);
    expect(file.headers.get("cache-control")).toContain("no-store");
    expect(await file.json()).toMatchObject({
      record_scope: "approved", project_id: "p", chemical_entities: [{ id: "chemical-a", documentId: "doc" }],
      reactions: [{ id: "r1" }], measurements: [{ id: "m1", normalizedValue: 0 }],
    });
    const updated = analysis();
    updated.extract_origin.reviewItems[0].status = "rejected";
    await db.prepare("UPDATE lab_analyses SET analysis_json=? WHERE id='doc'").bind(JSON.stringify(updated)).run();
    expect((await (await send(download, undefined, url)).json()).chemical_entities).toEqual([]);
  });

  it("escapes spreadsheet formulas and delimiters, preserves zeroes and writes three Excel sheets", async () => {
    const { send, link } = await setup();
    const csv = await (await send(download, undefined, await link("csv"))).text();
    const parsed = Papa.parse<Record<string,string>>(csv, { header: true, skipEmptyLines: true });
    expect(parsed.errors).toEqual([]);
    expect(parsed.data).toHaveLength(3);
    expect(parsed.data[0].name).toBe("'" + name);
    expect(parsed.data[2].value).toBe("0");
    const xlsx = await send(download, undefined, await link("xlsx"));
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await xlsx.arrayBuffer());
    expect(book.worksheets.map((s) => s.name)).toEqual(["chemicals", "reactions", "measurements"]);
    expect(book.worksheets[0].getCell("D2").value).toBe(name);
    expect(book.worksheets[0].getCell("D2").formula).toBeUndefined();
    expect(book.worksheets[2].getCell("F2").value).toBe(0);
  });

  it("requires an explicit target and validates project and single-document formats separately", async () => {
    const { send } = await setup();
    for (const data of [
      {}, { projectId: "p", documentId: "doc" }, { projectId: "p", exportFormat: "pdf" },
      { documentId: "doc", exportFormat: "csv" }, { analysisId: "doc", exportFormat: "../secret" },
    ]) expect((await send(create, data)).status).toBe(400);
    expect((await send(create, { documentId: "private" })).status).toBe(404);
    expect((await send(create, { projectId: "other" })).status).toBe(404);
    expect(await (await send(create, { analysisId: "doc", exportFormat: "markdown" })).json())
      .toMatchObject({ projectId: "p", downloadUrl: "/api/download/doc/markdown" });
  });
});
