import { personalProject, personalWorkspace } from "../storage/projects";
import { analyseAndPersist, analysisError, validOptions } from "./localAnalysis";
import { requireSession, type LabSession } from "../auth/jwt";
import type { ChemVaultLabBindings } from "../db/bindings";
import type { AnalysisPipelineResult, AnalysisUserOptions, StoredAnalysisRecord } from "../files/types";
import type { ReactionRow } from "../schemas/labSchema";
import {
  reviewState,
  toReviewItems,
  type ReviewStatus,
  type NormalizedRecord,
  type ImportedRecord,
} from "./reviewItems";
import { authorizeAnalysisUpload } from "../security/analysisUpload";
import { analysisMetadata, getPersistedAnalysis, listPersistedHistory } from "../storage/serverStore";

type LabRecordsResult =
  | { error: Response; session: null; records: StoredAnalysisRecord[] }
  | { error: null; session: LabSession; records: StoredAnalysisRecord[] };

type LabRecordResult =
  | { error: Response; session: LabSession | null; record: null }
  | { error: null; session: LabSession; record: StoredAnalysisRecord };

type LabUploadResult =
  | { error: Response; session: LabSession | null; result: null }
  | { error: null; session: LabSession; result: AnalysisPipelineResult };

export async function requireLabRecords(request: Request, env: ChemVaultLabBindings): Promise<LabRecordsResult> {
  const session = await requireSession(request, env);
  if (!session) return { error: authError(), session: null, records: [] as StoredAnalysisRecord[] };
  const params = new URL(request.url).searchParams;
  const project = params.get("projectId") || params.get("project_id");
  const documentId = params.get("documentId") || params.get("document_id");
  const records = await listPersistedHistory(env, session.sub);
  return {
    error: null,
    session,
    records: records.filter(
      (row) =>
        (!project || row.projectId === project) &&
        (!documentId || row.id === documentId || row.id === "extract-" + documentId),
    ),
  };
}

export async function requireLabRecord(
  request: Request,
  env: ChemVaultLabBindings,
  id: string,
): Promise<LabRecordResult> {
  const session = await requireSession(request, env);
  if (!session) return { error: authError(), session: null, record: null };
  const stored =
    (await getPersistedAnalysis(env, id, session.sub)) ??
    (await getPersistedAnalysis(env, "extract-" + id, session.sub));
  if (!stored) {
    return {
      error: Response.json({ error: "Lab analysis not found." }, { status: 404 }),
      session,
      record: null,
    };
  }
  return {
    error: null,
    session,
    record: {
      ...(await analysisMetadata(env, session.sub, stored.id)),
      id: stored.id,
      date: stored.createdAt,
      experimentTitle: stored.analysis.experiment_summary.experiment_title || "Untitled experiment",
      fileCount: stored.fileCount,
      status: "complete",
      analysis: stored.analysis,
      markdown: stored.markdown,
      latex: stored.latex,
      excelFilename: stored.excelFilename,
      remoteDownloads: {
        xlsx: `/api/download/${stored.id}/xlsx`,
        json: `/api/download/${stored.id}/json`,
        markdown: `/api/download/${stored.id}/markdown`,
        latex: `/api/download/${stored.id}/latex`,
      },
    } satisfies StoredAnalysisRecord,
  };
}

export async function analyseCompatUpload(request: Request, env: ChemVaultLabBindings): Promise<LabUploadResult> {
  const upload = await authorizeAnalysisUpload(request, env);
  if (upload.error) return { error: upload.error, session: upload.session, result: null };
  const { session, form } = upload;
  const options = readAnalysisOptions(form);
  if (!options) {
    await upload.releaseQuota();
    return { error: Response.json({ error: "Invalid metadata." }, { status: 400 }), session, result: null };
  }
  try {
    return { error: null, session, result: await analyseAndPersist(env, upload, options) };
  } catch (error) {
    return { error: analysisError(error), session, result: null };
  }
}

export function toDocument(record: StoredAnalysisRecord, session?: LabSession | null) {
  return {
    id: record.id,
    projectId: record.projectId ?? defaultProjectId(session),
    filename: record.sources?.[0]?.name || record.excelFilename,
    originalFilename: record.sources?.[0]?.name || record.analysis.experiment_summary.source_files[0] || null,
    fileType: record.sources?.[0]?.name.split(".").pop()?.toLowerCase() || "lab-analysis",
    mimeType: record.sources?.[0]?.type || "application/vnd.chemvault.lab+json",
    sources: record.sources ?? [],
    storageKey: null,
    fileSizeBytes: record.sources?.reduce((sum, file) => sum + file.size, 0) ?? null,
    status: "review_ready",
    createdAt: record.date,
    updatedAt: record.date,
    latestJob: toJob(record),
    labAnalysis: record.analysis,
    downloads: record.remoteDownloads,
  };
}

export function toUploadResponse(
  result: AnalysisPipelineResult,
  session?: LabSession | null,
  metadata?: Partial<StoredAnalysisRecord>,
) {
  const record = { ...pipelineResultToRecord(result), ...metadata };
  return {
    document: toDocument(record, session),
    job: toJob(record),
    downloads: record.remoteDownloads,
  };
}

export function toJob(record: StoredAnalysisRecord) {
  return {
    id: `lab-job-${record.id}`,
    documentId: record.id,
    jobType: "ai_extraction",
    status: "review_ready",
    error: null,
    createdAt: record.date,
    updatedAt: record.date,
  };
}

export { toReviewItems } from "./reviewItems";

// Restore the original Extract column values and stable IDs. The Lab tables are
// only a summary of that data, especially for documents with multiple reactions.
function fromOrigin<T extends { id: string; documentId: string }>(template: T, source?: ImportedRecord): T {
  if (!source) return template;
  const projected = { ...template };
  for (const key of Object.keys(template)) {
    if (key === "documentId") continue;
    const column = key.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());
    if (Object.hasOwn(source, column)) Object.assign(projected, { [key]: source[column] });
  }
  return projected;
}

export function toScientificDatabase(records: StoredAnalysisRecord[]) {
  const statuses = new Map<string, ReviewStatus>();
  const normalized = new Map<string, NormalizedRecord>();
  for (const record of records) {
    for (const [id, row] of Object.entries(reviewState(record.analysis).normalized_records || {}))
      normalized.set(id, row);
    for (const item of toReviewItems(record)) {
      if (!item.recordId) continue;
      // Every issue on a record must be approved before an approved-only export.
      const previous = statuses.get(item.recordId);
      if (!previous || previous === "approved" || item.status === "rejected") statuses.set(item.recordId, item.status);
    }
  }
  function project<T extends { id: string; validationStatus: string; validationWarnings: unknown[] }>(item: T) {
    const row = normalized.get(item.id);
    const reviewStatus = statuses.get(item.id) ?? "pending";
    if (!row) return { ...item, reviewStatus };
    return {
      ...item,
      ...row.fields,
      reviewStatus,
      updatedAt: row.updatedAt,
      validationStatus: row.warnings.length ? "needs_review" : item.validationStatus,
      validationWarnings: [...(item.validationWarnings || []), ...row.warnings],
    };
  }
  return {
    chemicalEntities: records.flatMap((record) => {
      const origin = reviewState(record.analysis).extract_origin;
      return record.analysis.reaction_table.map((row, index) => {
        const chemical = fromOrigin(toChemicalEntity(record, row, index), origin?.chemicalEntities[index]);
        if (origin) {
          chemical.rawAmount = chemical.amount == null ? null : String(chemical.amount);
          chemical.rawRole = chemical.role;
          chemical.rawName = chemical.rawName || chemical.name;
        }
        return project(chemical);
      });
    }),
    reactions: records.flatMap((record) => {
      const origin = reviewState(record.analysis).extract_origin;
      const template = toReactionRecord(record);
      return origin
        ? origin.reactions.map((source) => project({ ...fromOrigin(template, source), reactionId: source.id }))
        : [project(template)];
    }),
    measurements: records.flatMap((record) => {
      const origin = reviewState(record.analysis).extract_origin;
      return toMeasurementRecords(record).map((row, index) => {
        const source = origin?.measurements[index];
        const measurement = fromOrigin(row, source);
        if (source) {
          const value = source.raw_value ?? source.value_text ?? source.value_numeric ?? source.normalized_value;
          const unit = source.raw_unit ?? source.unit ?? source.normalized_unit;
          measurement.rawValue = value == null ? null : String(value);
          measurement.rawUnit = unit == null ? null : String(unit);
        }
        return project(measurement);
      });
    }),
  };
}

export function toSearchResponse(records: StoredAnalysisRecord[], query: string, matchedIds?: Set<string>) {
  const normalized = query.trim().toLowerCase();
  const filtered = normalized
    ? records.filter((record) => searchableText(record).includes(normalized) || matchedIds?.has(record.id))
    : records;
  const database = toScientificDatabase(filtered);
  return {
    documents: filtered.map((record) => ({
      id: record.id,
      projectId: record.projectId ?? defaultProjectId(null),
      filename: record.sources?.[0]?.name || record.excelFilename,
      fileType: "lab-analysis",
      status: "review_ready",
    })),
    chunks: [],
    records: [
      ...database.chemicalEntities.map((item) => ({
        id: item.id,
        documentId: item.documentId,
        recordType: "chemical_entity",
        label: item.normalizedName || item.rawName || "Chemical",
        reviewStatus: item.reviewStatus,
        validationStatus: item.validationStatus,
        confidence: item.confidence,
        evidence: item.evidence,
        preview: [item.rawName, item.formula, item.role].filter(Boolean).join(" "),
      })),
      ...database.reactions.map((item) => ({
        id: item.id,
        documentId: item.documentId,
        recordType: "reaction",
        label: item.reactionName || "Reaction",
        reviewStatus: item.reviewStatus,
        validationStatus: item.validationStatus,
        confidence: item.confidence,
        evidence: item.evidence,
        preview: item.yieldText || item.reactionName || "Reaction record",
      })),
      ...database.measurements.map((item) => ({
        id: item.id,
        documentId: item.documentId,
        recordType: "measurement",
        label: item.normalizedMeasurementType || item.measurementType,
        reviewStatus: item.reviewStatus,
        validationStatus: item.validationStatus,
        confidence: item.confidence,
        evidence: item.evidence,
        preview: item.rawText || `${item.subject || ""} ${item.rawValue || ""} ${item.rawUnit || ""}`.trim(),
      })),
    ],
  };
}

export function toProject(session?: LabSession | null) {
  const now = new Date().toISOString();
  return {
    id: defaultProjectId(session),
    userId: session?.sub || "chemvault-lab-user",
    workspaceId: defaultWorkspaceId(session),
    name: "Personal project",
    createdAt: now,
    updatedAt: now,
  };
}

export function toWorkspace(session?: LabSession | null) {
  const now = new Date().toISOString();
  return {
    id: defaultWorkspaceId(session),
    name: "ChemVault Lab",
    ownerUserId: session?.sub || "chemvault-lab-user",
    plan: "lab",
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function jsonUnsupported(message = "This Extract API surface has moved into the ChemVault Lab workspace.") {
  return Response.json(
    { error: message, replacement: "Use ChemVault Lab routes under /api on lab.chemvault.science." },
    { status: 410 },
  );
}

export function readAnalysisOptions(form: FormData): AnalysisUserOptions | null {
  const metadataRaw = String(form.get("metadata") || "{}");
  const parsed = parseMetadata(metadataRaw);
  if (!validOptions(parsed)) return null;
  return {
    projectId: String(form.get("projectId") || form.get("project_id") || parsed.projectId || "").trim(),
    uploadIntent: parsed.uploadIntent || "Auto detect",
    experimentName: parsed.experimentName || String(form.get("experimentName") || ""),
    courseName: parsed.courseName || String(form.get("courseName") || ""),
    experimentDate: parsed.experimentDate || String(form.get("experimentDate") || ""),
    operatorName: parsed.operatorName || String(form.get("operatorName") || ""),
    outputLanguage: parsed.outputLanguage || "English",
    generateExcel: parsed.generateExcel ?? true,
    generateJson: parsed.generateJson ?? true,
    generateMarkdown: parsed.generateMarkdown ?? true,
    generateLatex: parsed.generateLatex ?? true,
  };
}

function parseMetadata(metadataRaw: string): Partial<AnalysisUserOptions> | null {
  try {
    return JSON.parse(metadataRaw) as Partial<AnalysisUserOptions>;
  } catch {
    return null;
  }
}

function pipelineResultToRecord(result: AnalysisPipelineResult): StoredAnalysisRecord {
  return {
    id: result.id,
    date: result.createdAt,
    experimentTitle: result.analysis.experiment_summary.experiment_title || "Untitled experiment",
    fileCount: result.fileCount,
    status: "complete",
    analysis: result.analysis,
    markdown: result.markdown,
    latex: result.latex,
    excelFilename: result.excelFilename,
    remoteDownloads: {
      xlsx: `/api/download/${result.id}/xlsx`,
      json: `/api/download/${result.id}/json`,
      markdown: `/api/download/${result.id}/markdown`,
      latex: `/api/download/${result.id}/latex`,
    },
  };
}

function toChemicalEntity(record: StoredAnalysisRecord, row: ReactionRow, index: number) {
  return {
    id: `${record.id}:chemical:${index}`,
    documentId: record.id,
    rawName: row.chemical_name || null,
    normalizedName: row.chemical_name || null,
    name: row.chemical_name || null,
    formula: row.formula || null,
    normalizedFormula: row.formula || null,
    smiles: null,
    canonicalSmiles: null,
    inchi: null,
    inchiKey: null,
    cas: row.cas_number || null,
    rawAmount: row.mass !== null ? String(row.mass) : row.volume !== null ? String(row.volume) : null,
    normalizedAmount: row.moles !== null ? String(row.moles) : null,
    amount: row.mass !== null ? String(row.mass) : null,
    unit: row.mass_unit || row.volume_unit || null,
    normalizedUnit: row.moles !== null ? "mol" : null,
    role: row.role,
    normalizedRole: row.role,
    entityType: row.role,
    rawRole: row.role,
    validationStatus: row.notes ? "needs_review" : "pending",
    validationWarnings: row.notes ? [row.notes] : [],
    enrichmentStatus: "not_requested",
    enrichmentSource: null,
    pubchemCid: null,
    molecularWeight: row.molecular_weight,
    identifiers: { cas: row.cas_number || null },
    evidence: { quote: row.source_reference || row.notes || "" },
    confidence: record.analysis.experiment_summary.overall_confidence === "high" ? 0.85 : 0.55,
    createdAt: record.date,
    updatedAt: record.date,
  };
}

function toReactionRecord(record: StoredAnalysisRecord) {
  const analysis = record.analysis;
  return {
    id: `${record.id}:reaction`,
    documentId: record.id,
    reactionName: analysis.experiment_summary.detected_reaction || null,
    rawReactants: analysis.reaction_table.filter((row) => row.role === "reactant"),
    normalizedReactants: analysis.reaction_table.filter((row) => row.role === "reactant"),
    rawProducts: analysis.reaction_table.filter((row) => row.role === "product"),
    normalizedProducts: analysis.reaction_table.filter((row) => row.role === "product"),
    rawReagents: analysis.reaction_table.filter((row) => row.role === "reagent"),
    normalizedReagents: analysis.reaction_table.filter((row) => row.role === "reagent"),
    rawSolvents: analysis.reaction_table.filter((row) => row.role === "solvent"),
    normalizedSolvents: analysis.reaction_table.filter((row) => row.role === "solvent"),
    rawCatalysts: analysis.reaction_table.filter((row) => row.role === "catalyst"),
    normalizedCatalysts: analysis.reaction_table.filter((row) => row.role === "catalyst"),
    rawTemperature: analysis.procedure_timeline.find((step) => step.temperature)?.temperature || null,
    normalizedTemperature: null,
    rawTime: analysis.procedure_timeline.find((step) => step.time)?.time || null,
    normalizedTime: null,
    rawYieldValue: null,
    rawYieldUnit: null,
    normalizedYieldValue: null,
    normalizedYieldUnit: null,
    conditions: { experimentType: analysis.experiment_summary.experiment_type },
    yieldText: analysis.calculations.find((calculation) => /yield/i.test(calculation.name))?.notes || null,
    reactionId: `${record.id}:reaction`,
    evidence: { quote: analysis.experiment_summary.aim || analysis.experiment_summary.notes.join(" ") },
    confidence: confidenceNumber(analysis.experiment_summary.reaction_confidence),
    validationStatus: analysis.experiment_summary.reaction_confidence === "low" ? "needs_review" : "pending",
    validationWarnings: analysis.warnings,
    createdAt: record.date,
    updatedAt: record.date,
  };
}

function toMeasurementRecords(record: StoredAnalysisRecord) {
  const tableRecords = record.analysis.raw_data.tables.flatMap((table, tableIndex) =>
    table.rows.map((row, rowIndex) => ({
      id: `${record.id}:measurement:${tableIndex}:${rowIndex}`,
      documentId: record.id,
      measurementType: table.table_name || record.analysis.raw_data.data_type || "raw_data",
      normalizedMeasurementType: record.analysis.raw_data.data_type || table.table_name || "raw_data",
      subject: String(row.Sample || row.sample || row.Trial || row.trial || table.table_name || ""),
      rawValue: JSON.stringify(row),
      normalizedValue: null,
      rawUnit: null,
      normalizedUnit: null,
      rawText: JSON.stringify(row),
      rawConditions: { sourceReference: table.source_reference },
      normalizedConditions: null,
      conditions: { sourceReference: table.source_reference },
      evidence: { quote: table.source_reference || table.table_name },
      confidence: 0.7,
      validationStatus: "pending",
      validationWarnings: [],
      createdAt: record.date,
      updatedAt: record.date,
    })),
  );

  const calculationRecords = record.analysis.calculations.map((calculation, index) => ({
    id: `${record.id}:calculation:${index}`,
    documentId: record.id,
    measurementType: "calculation",
    normalizedMeasurementType: calculation.name,
    subject: calculation.name,
    rawValue: calculation.result === null ? null : String(calculation.result),
    normalizedValue: calculation.result === null ? null : String(calculation.result),
    rawUnit: calculation.unit || null,
    normalizedUnit: calculation.unit || null,
    rawText: calculation.formula,
    rawConditions: calculation.inputs,
    normalizedConditions: calculation.inputs,
    conditions: calculation.inputs,
    evidence: { quote: calculation.source_data || calculation.notes },
    confidence: confidenceNumber(calculation.confidence),
    validationStatus: calculation.calculation_status === "insufficient_data" ? "needs_review" : "pending",
    validationWarnings: calculation.notes ? [calculation.notes] : [],
    createdAt: record.date,
    updatedAt: record.date,
  }));

  return [...tableRecords, ...calculationRecords];
}

function searchableText(record: StoredAnalysisRecord) {
  const analysis = record.analysis;
  return [
    record.experimentTitle,
    ...analysis.experiment_summary.source_files,
    analysis.experiment_summary.experiment_type,
    analysis.experiment_summary.detected_reaction,
    analysis.experiment_summary.aim,
    ...analysis.reaction_table.map((row) => `${row.role} ${row.chemical_name} ${row.formula} ${row.notes}`),
    ...analysis.procedure_timeline.map((step) => `${step.operation} ${step.observation} ${step.materials.join(" ")}`),
    ...analysis.raw_data.tables.map(
      (table) => `${table.table_name} ${table.columns.join(" ")} ${JSON.stringify(table.rows)}`,
    ),
    ...analysis.warnings.map((warning) => `${warning.type} ${warning.message}`),
    JSON.stringify(reviewState(analysis).normalized_records || {}),
    JSON.stringify(reviewState(analysis).review_history || []),
  ]
    .join(" ")
    .toLowerCase();
}

function authError() {
  return Response.json(
    { error: "Authentication required. Sign in with ChemVault User System through ChemVault Lab." },
    { status: 401 },
  );
}

function defaultProjectId(session?: LabSession | null) {
  return personalProject(session?.sub || "default");
}

function defaultWorkspaceId(session?: LabSession | null) {
  return personalWorkspace(session?.sub || "default");
}

function confidenceNumber(confidence: string) {
  if (confidence === "high") return 0.85;
  if (confidence === "medium") return 0.6;
  if (confidence === "low") return 0.35;
  return null;
}
