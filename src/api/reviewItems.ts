import type { StoredAnalysisRecord } from "../files/types";
import type { LabAnalysis } from "../schemas/labSchema";

export const reviewStatuses = ["pending", "needs_review", "approved", "corrected", "rejected"] as const;
export type ReviewStatus = (typeof reviewStatuses)[number];
export type RecordType = "chemical_entity" | "reaction" | "measurement";
export type Fields = Record<string, string | null>;

export interface NormalizedRecord {
  recordType: RecordType;
  rawData: Fields;
  fields: Fields;
  warnings: string[];
  updatedAt: string;
}

export interface ReviewRevision {
  itemId: string;
  status: ReviewStatus;
  extractedData?: Record<string, unknown>;
  reason?: string;
  updatedAt: string;
}

export interface ReviewState {
  review_version?: number;
  review_history?: ReviewRevision[];
  normalized_records?: Record<string, NormalizedRecord>;
  extract_origin?: {
    chemicalEntities: ImportedRecord[];
    reactions: ImportedRecord[];
    measurements: ImportedRecord[];
    reviewItems: Array<{
      id: string;
      record_type: RecordType;
      record_id: string | null;
      issue_type?: string;
      message?: string;
      status: ReviewStatus;
      extracted_data?: Record<string, unknown>;
      evidence?: { quote: string };
      confidence?: number;
      created_at: string;
      updated_at: string;
    }>;
  };
}

export type ImportedRecord = { id: string } & Record<string, unknown>;

// These fields belong to authenticated reviewers. They are intentionally outside
// the schema used to parse untrusted model output.
export function reviewState(analysis: LabAnalysis): ReviewState {
  return analysis as LabAnalysis & ReviewState;
}

export function isOpen(status: ReviewStatus) {
  return status === "pending" || status === "needs_review";
}

interface ReviewSource {
  id: string;
  documentId: string;
  recordType: RecordType | "metadata";
  recordId: string | null;
  status: ReviewStatus;
  issueType: string;
  message: string;
  extractedData: Record<string, unknown>;
  normalizedFields?: Fields;
  evidence: { quote: string } | null;
  confidence: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewItem extends ReviewSource {
  revision: number;
  history: ReviewRevision[];
}

export function describeFields(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .filter(([, value]) => value != null && value !== "")
    .map(([key, value]) => `${key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()} = ${typeof value === "object" ? JSON.stringify(value) : value}`)
    .join(", ");
}

function metadataIssues(record: StoredAnalysisRecord): ReviewSource[] {
  return [
    ...record.analysis.missing_data.map<ReviewSource>((item, index) => ({
      id: `${record.id}:missing:${index}`,
      documentId: record.id,
      recordType: "metadata",
      recordId: null,
      status: "needs_review",
      issueType: "missing_data",
      message: `${item.item}: ${item.why_it_matters}`,
      extractedData: {
        item: item.item,
        suggestedUserCheck: item.suggested_user_check,
        severity: item.severity,
      },
      evidence: null,
      confidence: severityConfidence(item.severity),
      createdAt: record.date,
      updatedAt: record.date,
    })),
    ...record.analysis.warnings.map<ReviewSource>((warning, index) => ({
      id: `${record.id}:warning:${index}`,
      documentId: record.id,
      recordType: "metadata",
      recordId: null,
      status: "needs_review",
      issueType: warning.type || "warning",
      message: warning.message,
      extractedData: {
        severity: warning.severity,
      },
      evidence: null,
      confidence: warning.severity === "high" ? 0.35 : warning.severity === "low" ? 0.75 : 0.55,
      createdAt: record.date,
      updatedAt: record.date,
    })),
  ];
}

function severityConfidence(severity: string) {
  if (severity === "high") return 0.25;
  if (severity === "medium") return 0.5;
  return 0.75;
}

export function toReviewItems(record: StoredAnalysisRecord): ReviewItem[] {
  const { review_history: history = [], normalized_records: normalized = {}, extract_origin: origin } = reviewState(record.analysis);
  const items = new Map<string, ReviewItem>();
  function add(source: ReviewSource) {
    items.set(source.id, { ...source, revision: 0, history: [] });
  }
  metadataIssues(record).forEach(add);
  const importedIds = new Set<string>();
  for (const old of origin?.reviewItems || []) {
    if (old.record_id) importedIds.add(old.record_id);
    const row = old.record_id ? normalized[old.record_id] : undefined;
    add({
      id: old.id, documentId: record.id, recordType: old.record_type, recordId: old.record_id,
      status: old.status, issueType: old.issue_type || old.record_type || "review",
      message: [old.message, ...(row?.warnings || [])].filter(Boolean).join(" ") || "Check the imported record.",
      extractedData: row?.rawData ?? old.extracted_data ?? {}, normalizedFields: row?.fields, evidence: old.evidence || null,
      confidence: old.confidence ?? null, createdAt: old.created_at, updatedAt: row?.updatedAt ?? old.updated_at,
    });
    items.get(old.id)!.history.push({
      itemId: old.id, status: old.status, updatedAt: old.updated_at,
      extractedData: old.extracted_data, reason: "Imported from Extract.",
    });
  }
  for (const [id, row] of Object.entries(normalized)) {
    if (importedIds.has(id)) continue;
    add({
      id: `${id}:review`,
      documentId: record.id,
      recordType: row.recordType,
      recordId: id,
      status: row.warnings.length ? "needs_review" : "pending",
      issueType: row.recordType,
      message: row.warnings.join(" ") || "Check the normalized values against the source.",
      extractedData: row.rawData,
      normalizedFields: row.fields,
      evidence: null,
      confidence: null,
      createdAt: record.date,
      updatedAt: row.updatedAt,
    });
  }
  for (const change of history) {
    const item = items.get(change.itemId);
    if (!item) continue;
    item.history.push(change);
    item.revision++;
    item.status = change.status;
    if (change.extractedData && (!item.recordId || !normalized[item.recordId])) item.extractedData = change.extractedData;
    if (change.updatedAt >= item.updatedAt) item.updatedAt = change.updatedAt;
  }
  return [...items.values()];
}

export function reviewReportRows(analysis: LabAnalysis) {
  const state = reviewState(analysis);
  const rows = (state.extract_origin?.reviewItems || []).map((item) => [
    item.id, item.status, item.updated_at, [item.message, describeFields(item.extracted_data || {})].filter(Boolean).join(" • "),
  ]);
  for (const [id, row] of Object.entries(state.normalized_records || {})) {
    rows.push([id, "Normalized", row.updatedAt, [describeFields(row.fields), ...row.warnings].filter(Boolean).join(" • ")]);
  }
  for (const change of state.review_history || []) {
    rows.push([change.itemId, change.status, change.updatedAt, [describeFields(change.extractedData || {}), change.reason].filter(Boolean).join(" • ")]);
  }
  return rows;
}
