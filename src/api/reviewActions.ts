import { z } from "zod";
import { recordProductEvent } from "../analytics/events";
import { requireSession } from "../auth/jwt";
import type { ChemVaultLabBindings } from "../db/bindings";
import { generateMarkdownSummary } from "../export/markdown";
import type { StoredAnalysisRecord } from "../files/types";
import { requireLabRecord, toScientificDatabase } from "./extractCompat";
import { isOpen, reviewState, reviewStatuses, toReviewItems, type Fields, type RecordType, type ReviewRevision } from "./reviewItems";
import { mergeRawData, normalizeRecord } from "./reviewNormalization";

const data = z.record(z.string(), z.unknown()).refine((fields) => Object.keys(fields).length > 0);
const patchSchema = z.object({
  status: z.enum(reviewStatuses).optional(),
  reason: z.string().trim().max(2000).optional(),
  extractedData: data.optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
}).strict().refine((patch) => patch.status || patch.extractedData);
const normalizeSchema = z.object({ rawData: data.nullish(), expectedRevision: z.number().int().nonnegative().optional() }).strict();
const types: Record<string, RecordType> = {
  chemical: "chemical_entity", chemicalentity: "chemical_entity",
  reaction: "reaction", reactionrecord: "reaction",
  measurement: "measurement", measurementrecord: "measurement",
};

function error(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

function conflict() {
  return error("This analysis changed. Reload the page before saving again.", 409);
}

function decoded(id: string) {
  try { return decodeURIComponent(id); } catch { return ""; }
}

async function importedDocument(request: Request, env: ChemVaultLabBindings, id: string, type?: RecordType) {
  const session = await requireSession(request, env);
  if (!session) return error("Authentication required.", 401);
  if (!env.LAB_DB) return error("Review and normalization require persistent storage.", 503);
  const path = type ? { chemical_entity: "chemicalEntities", reaction: "reactions", measurement: "measurements" }[type] : "reviewItems";
  const normalized = !type && id.endsWith(":review");
  const row = await env.LAB_DB.prepare(
    `SELECT a.id FROM lab_analyses a, json_each(a.analysis_json, ?) item
     WHERE a.owner_id = ? AND ${normalized ? "item.key" : "json_extract(item.value, '$.id')"} = ? LIMIT 1`,
  ).bind(normalized ? "$.normalized_records" : "$.extract_origin." + path, session.sub,
    normalized ? id.slice(0, -7) : id).first<{ id: string }>();
  return row?.id;
}

async function readBody(request: Request) {
  if (Number(request.headers.get("Content-Length")) > 32768) return null;
  const text = await request.text();
  if (text.length > 32768) return null;
  try { return text.trim() ? JSON.parse(text) : {}; } catch { return null; }
}

// Keep the analysis, audit trail and summary in a single owner-scoped write.
// Concurrent changes must not overwrite one another, even on different items.
async function save(env: ChemVaultLabBindings, owner: string, record: StoredAnalysisRecord) {
  const state = reviewState(record.analysis);
  const version = state.review_version ?? 0;
  state.review_version = version + 1;
  const json = JSON.stringify(record.analysis);
  const markdown = generateMarkdownSummary(record.analysis);
  if (new TextEncoder().encode(json + markdown).byteLength > 1_900_000) {
    return error("The review exceeds the document storage limit. No changes were saved.", 413);
  }
  const result = await env.LAB_DB!.prepare(
    `UPDATE lab_analyses SET analysis_json = ?, markdown = ?
     WHERE owner_id = ? AND id = ? AND created_at = ?
       AND COALESCE(json_extract(analysis_json, '$.review_version'), 0) = ?`,
  ).bind(json, markdown, owner, record.id, record.date, version).run();
  if (!result.success) return error("The review could not be saved.", 503);
  return result.meta.changes === 1 ? null : conflict();
}

export async function reviewItem(request: Request, env: ChemVaultLabBindings, encodedId: string) {
  const id = decoded(encodedId);
  const documentId = id.match(/^(.+):(?:missing:\d+|warning:\d+|(?:chemical:\d+|reaction|calculation:\d+|measurement:\d+:\d+):review)$/)?.[1]
    ?? await importedDocument(request, env, id);
  if (documentId instanceof Response) return documentId;
  if (!documentId) return error("Review item not found.", 404);
  const result = await requireLabRecord(request, env, documentId);
  if (result.error) return result.error;
  if (!env.LAB_DB) return error("Reviews require persistent storage.", 503);
  const { record, session } = result;
  const item = toReviewItems(record).find((entry) => entry.id === id);
  if (!item) return error("Review item not found.", 404);
  if (request.method === "GET") return Response.json(item);

  const parsed = patchSchema.safeParse(await readBody(request));
  if (!parsed.success) return error("Supply a valid review status or corrected fields.");
  const patch = parsed.data;
  if (patch.expectedRevision !== undefined && patch.expectedRevision !== item.revision) return conflict();
  const status = patch.status ?? "corrected";
  if (status === "corrected" && !patch.extractedData) return error("A correction requires extractedData.");
  const state = reviewState(record.analysis);
  const change: ReviewRevision = {
    itemId: id, status, extractedData: patch.extractedData, reason: patch.reason, updatedAt: new Date().toISOString(),
  };
  if (item.recordId && item.recordType !== "metadata" && change.extractedData) {
    const current = state.normalized_records?.[item.recordId]?.rawData
      ?? sourceRows(record).find((row) => row.id === item.recordId && row.type === item.recordType)?.raw;
    if (!current) return error("Record not found.", 404);
    const corrected = mergeRawData(current, change.extractedData);
    if (!corrected) return error("Unsupported field or value for this record.");
    (state.normalized_records ??= {})[item.recordId] = normalizeRecord(item.recordType, corrected, change.updatedAt);
  }
  (state.review_history ??= []).push(change);
  const failure = await save(env, session.sub, record);
  if (failure) return failure;
  if (status === "corrected" || status === "rejected") {
    await recordProductEvent(env, {
      eventName: status === "corrected" ? "review_corrected" : "result_rejected",
      subjectId: session.sub,
      properties: { hasExtractedData: Boolean(change.extractedData), hasReason: Boolean(change.reason) },
    }).catch(() => false);
  }
  return Response.json(toReviewItems(record).find((entry) => entry.id === id));
}

function sourceRows(record: StoredAnalysisRecord) {
  const rows: { id: string; type: RecordType; raw: Fields }[] = [];
  const { chemicalEntities, reactions, measurements } = toScientificDatabase([record]);
  for (const chemical of chemicalEntities) {
    rows.push({ id: chemical.id, type: "chemical_entity", raw: {
      name: chemical.rawName, formula: chemical.formula, role: chemical.rawRole,
      amount: chemical.rawAmount ?? chemical.normalizedAmount, unit: chemical.unit || chemical.normalizedUnit,
    } });
  }
  const yieldResult = record.analysis.calculations.find((row) => /yield/i.test(row.name));
  for (const reaction of reactions) {
    rows.push({ id: reaction.id, type: "reaction", raw: {
      reactionName: reaction.reactionName, temperature: reaction.rawTemperature, time: reaction.rawTime,
      yieldValue: yieldResult?.result?.toString() ?? (reaction.rawYieldValue == null ? reaction.yieldText : String(reaction.rawYieldValue)),
      yieldUnit: yieldResult?.unit || reaction.rawYieldUnit || null,
    } });
  }
  for (const row of measurements) {
    const raw: Fields = {
      measurementType: row.measurementType === "calculation" ? row.subject : row.measurementType,
      value: row.rawValue == null ? null : String(row.rawValue), unit: row.rawUnit, target: row.subject,
    };
    if (row.id.startsWith(record.id + ":measurement:")) {
      const tableRow = JSON.parse(row.rawValue!) as Record<string, unknown>;
      const entries = Object.entries(tableRow);
      const named = entries.find(([key]) => /^(value|result|reading|measurement)$/i.test(key));
      const numeric = entries.filter(([key, value]) => !/^(id|trial|sample|no\.?|index)$/i.test(key) &&
        (typeof value === "number" || (typeof value === "string" && /^[-+]?\d+(?:\.\d+)?$/.test(value))));
      const measured = named || (numeric.length === 1 ? numeric[0] : null);
      const unit = entries.find(([key]) => /^units?$/i.test(key))?.[1];
      raw.value = measured?.[1] == null ? null : String(measured[1]);
      raw.unit = typeof unit === "string" ? unit : measured?.[0].match(/\(([^)]+)\)$/)?.[1] ?? null;
    }
    rows.push({ id: row.id, type: "measurement", raw });
  }
  return rows;
}

export async function normalize(request: Request, env: ChemVaultLabBindings, encodedId: string, recordType?: string) {
  const id = decoded(encodedId);
  const typeKey = recordType?.toLowerCase().replace(/[ _-]/g, "");
  const type = typeKey && Object.hasOwn(types, typeKey) ? types[typeKey] : null;
  if (recordType !== undefined && !type) return error("Unsupported record type.");
  const documentId = type ? id.match(/^(.+):(?:chemical:\d+|reaction|calculation:\d+|measurement:\d+:\d+)$/)?.[1]
    ?? await importedDocument(request, env, id, type) : id;
  if (documentId instanceof Response) return documentId;
  if (!documentId) return error("Record not found.", 404);
  const result = await requireLabRecord(request, env, documentId);
  if (result.error) return result.error;
  if (!env.LAB_DB) return error("Normalization requires persistent storage.", 503);
  const { record, session } = result;
  const parsed = normalizeSchema.safeParse(await readBody(request));
  if (!parsed.success) return error("Invalid normalization request.");
  const { rawData, expectedRevision } = parsed.data;
  if (rawData && !type) return error("Use a single record to change rawData.");
  const state = reviewState(record.analysis);
  if (expectedRevision !== undefined && (state.review_version ?? 0) !== expectedRevision) return conflict();
  const rows = sourceRows(record).filter((row) => !type || (row.type === type && row.id === id));
  if (!rows.length) return error("Record not found.", 404);
  const normalized = state.normalized_records ??= {};
  const now = new Date().toISOString();
  for (const row of rows) {
    const current = normalized[row.id]?.rawData ?? row.raw;
    const raw = rawData ? mergeRawData(current, rawData) : current;
    if (!raw) return error("Unsupported field or value for this record.");
    normalized[row.id] = normalizeRecord(row.type, raw, now);
    if (rawData && JSON.stringify(current) !== JSON.stringify(raw)) {
      for (const review of toReviewItems(record).filter((entry) => entry.recordId === row.id)) {
        (state.review_history ??= []).push({
          itemId: review.id, status: "needs_review", extractedData: rawData,
          reason: "Source fields changed during normalization.", updatedAt: now,
        });
      }
    }
  }
  const failure = await save(env, session.sub, record);
  if (failure) return failure;
  const reviewItems = toReviewItems(record).filter((row) => !type || row.recordId === id);
  return Response.json({
    status: "completed", updatedRecords: rows.length, revision: state.review_version,
    reviewItems, pendingReviews: reviewItems.filter((row) => isOpen(row.status)).length,
    ...(type ? { record: normalized[id] } : {}),
  }, { status: type ? 200 : 201 });
}
