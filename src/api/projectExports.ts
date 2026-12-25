import ExcelJS from "exceljs";
import { requireSession } from "../auth/jwt";
import type { ChemVaultLabBindings } from "../db/bindings";
import type { StoredAnalysisRecord } from "../files/types";
import { canUseProject, personalProject } from "../storage/projects";
import { toScientificDatabase } from "./extractCompat";
import { toReviewItems } from "./reviewItems";

const projectFormats = ["json", "csv", "xlsx"] as const;
const documentFormats = ["xlsx", "json", "markdown", "latex"] as const;
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

type ProjectFormat = typeof projectFormats[number];
type DocumentRow = { id: string; projectId: string; date: string };
type DataRow = Record<string, unknown>;

function fail(error: string, status = 400) {
  return Response.json({ error, detail: error }, { status, headers: privateHeaders });
}

function projectLink(projectId: string, exportFormat: ProjectFormat) {
  const query = new URLSearchParams({ projectId, exportFormat });
  const issued = new Date().toISOString();
  return {
    id: `project:${projectId}:${exportFormat}`, projectId, exportFormat,
    status: "ready", recordScope: "approved", delivery: "on-demand", storageKey: null,
    createdAt: issued, updatedAt: issued, error: null,
    downloadUrl: `/api/exports/download?${query}`,
  };
}

function documentLink(row: DocumentRow, exportFormat: string) {
  return {
    id: `${row.id}:${exportFormat}`, projectId: row.projectId, exportFormat,
    status: "completed", storageKey: null, error: null, createdAt: row.date, updatedAt: row.date,
    downloadUrl: `/api/download/${encodeURIComponent(row.id)}/${exportFormat}`,
  };
}

const documentQuery = `SELECT a.id, a.created_at AS date, COALESCE(p.project_id, ?) AS projectId
  FROM lab_analyses a LEFT JOIN lab_project_analyses p ON p.analysis_id=a.id AND p.owner_id=a.owner_id
  WHERE a.owner_id=?`;

// These are stable download links, not snapshots. GET reconstructs the same
// catalogue after a refresh. Download always rechecks access and approvals.
export const listExports: PagesFunction<ChemVaultLabBindings> = async ({ env, request }) => {
  const session = await requireSession(request, env);
  if (!session) return fail("Sign in to ChemVault Lab.", 401);
  if (!env.LAB_DB) return fail("Lab database unavailable.", 503);
  const owner = session.sub;
  const query = new URL(request.url).searchParams;
  const filter = query.get("projectId") ?? query.get("project_id");
  if (filter !== null && !await canUseProject(env, owner, filter)) return fail("Project not found.", 404);
  const personal = personalProject(owner);
  const ids = filter ? [filter] : [personal, ...(await env.LAB_DB.prepare(
    "SELECT id FROM lab_projects WHERE owner_id=? ORDER BY created_at DESC",
  ).bind(owner).all<{id: string}>()).results.map((p) => p.id)];
  const projects = ids.flatMap((id) => projectFormats.map((format) => projectLink(id, format)));
  if (filter) return Response.json(projects, { headers: privateHeaders });
  const rows = await env.LAB_DB.prepare(documentQuery + " ORDER BY a.created_at DESC")
    .bind(personal, owner).all<DocumentRow>();
  const documents = rows.results.flatMap((row) => documentFormats.map((format) => documentLink(row, format)));
  return Response.json([...projects, ...documents], { headers: privateHeaders });
};

export const createExport: PagesFunction<ChemVaultLabBindings> = async ({ env, request }) => {
  const session = await requireSession(request, env);
  if (!session) return fail("Sign in to ChemVault Lab.", 401);
  if (!env.LAB_DB) return fail("Lab database unavailable.", 503);
  const body = await request.json<Record<string, unknown>>().catch(() => null);
  const project = body?.projectId ?? body?.project_id;
  const document = body?.documentId ?? body?.analysisId ?? body?.document_id;
  if ((project == null) === (document == null)) return fail("Select one project or one document.");
  const format = body?.exportFormat ?? body?.export_format ?? (project ? "json" : "xlsx");
  if (typeof format !== "string") return fail("Invalid export format.");
  const normalized = format.trim().toLowerCase();
  if (project != null) {
    const supported = projectFormats.find((value) => value === normalized);
    if (!supported) return fail("Use JSON, CSV or XLSX for project exports.");
    if (typeof project !== "string" || !await canUseProject(env, session.sub, project)) return fail("Project not found.", 404);
    return Response.json(projectLink(project, supported), { status: 201, headers: privateHeaders });
  }
  if (!documentFormats.some((value) => value === normalized)) return fail("Unsupported document export format.");
  if (typeof document !== "string" || !document.trim()) return fail("Select a document.");
  const row = await env.LAB_DB.prepare(documentQuery + " AND a.id=?")
    .bind(personalProject(session.sub), session.sub, document).first<DocumentRow>();
  if (!row) return fail("Lab analysis not found.", 404);
  return Response.json(documentLink(row, normalized), { status: 201, headers: privateHeaders });
};

async function approvedPayload(db: D1Database, owner: string, projectId: string) {
  const result = await db.prepare(
    `SELECT a.id, a.created_at AS date, a.experiment_title AS experimentTitle,
            a.file_count AS fileCount, a.status, a.excel_filename AS excelFilename, a.analysis_json
     FROM lab_analyses a LEFT JOIN lab_project_analyses p ON p.analysis_id=a.id AND p.owner_id=a.owner_id
     WHERE a.owner_id=? AND COALESCE(p.project_id,?)=? ORDER BY a.created_at DESC, a.id DESC`,
  ).bind(owner, personalProject(owner), projectId).all<Omit<StoredAnalysisRecord, "analysis"> & { analysis_json: string }>();
  const chemical_entities: DataRow[] = [];
  const reactions: DataRow[] = [];
  const measurements: DataRow[] = [];
  // Resolve approvals per document. Imported identifiers may repeat across sources.
  for (const { analysis_json, ...row } of result.results) {
    const record = { ...row, projectId, analysis: JSON.parse(analysis_json) };
    const data = toScientificDatabase([record]);
    const approvals = new Set(toReviewItems(record)
      .filter((item) => item.recordId && item.status === "approved")
      .map((item) => item.recordType + ":" + item.recordId));
    // Require an approval for this record type as well as the aggregate status.
    // A legacy chemical and reaction can have the same source ID.
    const approved = (kind: string) => (item: { id: string; reviewStatus: string }) =>
      item.reviewStatus === "approved" && approvals.has(kind + ":" + item.id);
    chemical_entities.push(...data.chemicalEntities.filter(approved("chemical_entity")));
    reactions.push(...data.reactions.filter(approved("reaction")));
    measurements.push(...data.measurements.filter(approved("measurement")));
  }
  return {
    project_id: projectId, created_at: new Date().toISOString(), record_scope: "approved",
    chemical_entities, reactions, measurements,
  };
}

const headers = [
  "record_type", "record_id", "document_id", "name", "normalized_name", "value", "unit",
  "validation_status", "confidence", "evidence", "payload",
];

function exportRow(kind: string, row: DataRow) {
  return [
    kind, row.id, row.documentId,
    row.rawName ?? row.name ?? row.reactionName ?? row.measurementType ?? row.subject,
    row.normalizedName ?? row.normalizedMeasurementType,
    row.normalizedValue ?? row.rawValue ?? row.normalizedYieldValue ?? row.rawYieldValue,
    row.normalizedUnit ?? row.rawUnit ?? row.normalizedYieldUnit ?? row.rawYieldUnit,
    row.validationStatus, row.confidence, JSON.stringify(row.evidence ?? {}), JSON.stringify(row),
  ].map((value) => {
    if (value == null) return "";
    if (typeof value === "string" || typeof value === "number") return value;
    return JSON.stringify(value);
  });
}

function csvCell(value: string | number) {
  if (typeof value === "number") return String(value);
  // Quote separators/newlines and prevent spreadsheet formula interpretation.
  const safe = /^[\s\uFEFF]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export const downloadProjectExport: PagesFunction<ChemVaultLabBindings> = async ({ env, request }) => {
  const session = await requireSession(request, env);
  if (!session) return fail("Sign in to ChemVault Lab.", 401);
  if (!env.LAB_DB) return fail("Lab database unavailable.", 503);
  const params = new URL(request.url).searchParams;
  const project = params.get("projectId");
  const format = projectFormats.find((value) => value === params.get("exportFormat"));
  if (!project || !format) return fail("Choose a project and a supported format.");
  if (!await canUseProject(env, session.sub, project)) return fail("Project not found.", 404);
  const payload = await approvedPayload(env.LAB_DB, session.sub, project);
  function attachment(body: BodyInit, mime: string) {
    return new Response(body, { headers: {
      ...privateHeaders, "Content-Type": mime,
      "Content-Disposition": `attachment; filename="chemvault-approved.${format}"`,
    } });
  }
  if (format === "json") return attachment(JSON.stringify(payload, null, 2), "application/json;charset=utf-8");
  const groups = [
    ["chemicals", "chemical_entity", payload.chemical_entities],
    ["reactions", "reaction", payload.reactions],
    ["measurements", "measurement", payload.measurements],
  ] as const;
  if (format === "csv") {
    const rows = [headers.join(",")];
    for (const [, kind, group] of groups) {
      for (const row of group) rows.push(exportRow(kind, row).map(csvCell).join(","));
    }
    return attachment(rows.join("\r\n") + "\r\n", "text/csv;charset=utf-8");
  }
  const book = new ExcelJS.Workbook();
  for (const [name, kind, group] of groups) {
    const sheet = book.addWorksheet(name);
    sheet.addRow(headers);
    for (const row of group) {
      const cells = exportRow(kind, row);
      if (cells.some((cell) => typeof cell === "string" && cell.length > 32_767) || sheet.rowCount >= 1_048_576) {
        return fail("This project exceeds Excel limits. Choose JSON or CSV.", 422);
      }
      sheet.addRow(cells);
    }
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    sheet.columns.forEach((column, index) => { column.width = [20, 38, 38, 26, 26, 18, 14, 20, 14, 48, 64][index]; });
  }
  const bytes = await book.xlsx.writeBuffer();
  return attachment(Uint8Array.from(new Uint8Array(bytes)).buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
};
