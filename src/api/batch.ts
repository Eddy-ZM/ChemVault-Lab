import { LocalFailure } from "../ai/localQueue";
import type { ChemVaultLabBindings } from "../db/bindings";
import { getFileExtension } from "../files/fileTypes";
import { authorizeAnalysisUpload, consumeAnalysisRateLimit, requireAnalysisSession, validateAnalysisFiles } from "../security/analysisUpload";
import { analysisLimitsForPlan, BillingEntitlementError, resolveBillingEntitlements } from "../security/billingEntitlements";
import {
  attachBatchReservation, batchSourceKey, cancelBatchJob, claimBatchItem, createBatchJob, finishBatchItem, getBatchItem,
  getBatchJob, listBatchJobs, retryBatchJob, type BatchDetail,
} from "../storage/batchJobs";
import { canUseProject, personalProject, projectForAnalysis } from "../storage/projects";
import { deletePersistedAnalysis, persistAnalysis, readAnalysisSources } from "../storage/serverStore";
import { readAnalysisOptions } from "./extractCompat";
import { runLocalAnalysis } from "./localAnalysis";

type Context = {
  env: ChemVaultLabBindings;
  request: Request;
};

function reject(message: string, status: number, headers?: HeadersInit) {
  return Response.json({ error: message, detail: message }, { status, headers });
}

function responseFor(job: BatchDetail | null) {
  return job ? Response.json(job) : reject("Batch job not found.", 404);
}

async function bodyObject(request: Request) {
  const value: unknown = await request.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

async function requestQuota(env: ChemVaultLabBindings, owner: string) {
  try {
    const billing = await resolveBillingEntitlements(env, owner);
    const allowance = await consumeAnalysisRateLimit(env.LAB_DB!, owner, analysisLimitsForPlan(billing.plan));
    if (allowance.allowed === false) {
      const message = allowance.scope === "daily"
        ? "Daily quota reached. Resume this batch after midnight UK time."
        : `Rate limit reached. Resume in ${allowance.retryAfterSeconds} seconds.`;
      return Response.json({
        error: message, detail: message,
        code: allowance.scope === "daily" ? "ANALYSIS_DAILY_QUOTA_EXCEEDED" : "ANALYSIS_RATE_LIMITED",
        quota: allowance.scope === "daily" ? allowance.quota : undefined,
      }, { status: 429, headers: { "Retry-After": String(allowance.retryAfterSeconds), "Cache-Control": "no-store" } });
    }
    return allowance;
  } catch (error) {
    if (error instanceof BillingEntitlementError) return reject(error.message, error.status);
    return reject("Analysis quota is unavailable. Resume this batch later.", 503);
  }
}

// Run one item per foreground request. An interrupted tab can resume from D1,
// and two tabs can never both claim the same work.
async function processNext(env: ChemVaultLabBindings, owner: string, id: string) {
  const item = await claimBatchItem(env, owner, id);
  if (!item) return { idle: true };
  const key = batchSourceKey(owner, id, item.id);
  let failure = "The file could not be analysed. Check the file and retry.";
  let persisted = false;
  try {
    if (!await canUseProject(env, owner, item.project_id) ||
        (item.source_analysis_id && await projectForAnalysis(env, owner, item.source_analysis_id) !== item.project_id)) {
      await finishBatchItem(env, item, "failed", "The source project is unavailable.");
      return {};
    }
    let files: File[] = [];
    if (item.source_analysis_id) {
      files = await readAnalysisSources(env, owner, item.source_analysis_id);
    } else {
      const object = await env.LAB_BUCKET!.get(key);
      if (object) files.push(new File([await object.arrayBuffer()], item.file_name, { type: item.file_type || "" }));
    }
    const invalid = validateAnalysisFiles(files);
    if (invalid) {
      await finishBatchItem(env, item, "failed", files.length ? invalid : "Original files unavailable. Upload them again.");
      return {};
    }
    const reservation = await requestQuota(env, owner);
    if (reservation instanceof Response) {
      await finishBatchItem(env, item, "queued", null);
      return { rejection: reservation };
    }
    let attached = false;
    try {
      attached = await attachBatchReservation(env, item, reservation.reservationId);
    } finally {
      if (!attached) await reservation.releaseQuota();
    }
    if (!attached) return { idle: true };
    const result = await runLocalAnalysis(env, owner, files, JSON.parse(item.options_json));
    const current = await getBatchItem(env, owner, item.id);
    if (current?.status !== "running" || current.attempts !== item.attempts) return { idle: true };
    // Always write a fresh result. Original analyses, reviews and exports remain intact.
    result.id = item.output_id;
    failure = "The analysis could not be saved. Retry this item.";
    try {
      await persistAnalysis(env, result, files, owner, item.project_id);
    } catch (error) {
      // D1 can commit the output and then lose the response. Check the
      // attempt's reserved output ID before treating it as a retryable failure.
      const stored = await env.LAB_DB!.prepare("SELECT id FROM lab_analyses WHERE owner_id=? AND id=?")
        .bind(owner, result.id).first();
      if (!stored) throw error;
    }
    persisted = true;
    const saved = await finishBatchItem(env, item, "completed", null);
    if (!saved) {
      const latest = await getBatchItem(env, owner, item.id);
      if (!latest || latest.status === "cancelled") await deletePersistedAnalysis(env, result.id, owner);
      return { idle: true };
    }
    if (!item.source_analysis_id) await env.LAB_BUCKET!.delete(key).catch(() => undefined);
    return {};
  } catch (error) {
    // A saved result can be recovered by claimBatchItem if acknowledgement
    // was interrupted. Never mark it retryable or spend its allowance twice.
    if (persisted) throw error;
    await finishBatchItem(env, item, "failed", error instanceof LocalFailure ? error.message : failure);
    return {};
  }
}

// The local worker can take up to 200 seconds. Only an explicit foreground
// process request advances the batch, including jobs created by legacy clients.
function created(batchJob: BatchDetail) {
  return Response.json({
    batchJobId: batchJob.id, documents: batchJob.totalItems, jobs: batchJob.items, batchJob,
    processUrl: `/api/batch/jobs/${batchJob.id}/process`,
    estimatedTotalCostUsd: batchJob.estimatedTotalCostUsd,
    estimatedInputTokens: batchJob.estimatedInputTokens,
    estimatedOutputTokens: batchJob.estimatedOutputTokens,
  }, { status: 201 });
}

export const uploadBatch: PagesFunction<ChemVaultLabBindings> = async (context) => {
  const { request, env } = context;
  const upload = await authorizeAnalysisUpload(request, env, "batch-upload");
  if (upload.error) return upload.error;
  // Staging does not run inference. Charge each item when the client processes it.
  await upload.releaseQuota();
  const { files, form, session } = upload;
  const options = readAnalysisOptions(form);
  if (!options) return reject("Invalid analysis metadata.", 400);
  const project = options.projectId || personalProject(session.sub);
  if (!await canUseProject(env, session.sub, project)) return reject("Project not found.", 404);
  if (files.some((file) => !getFileExtension(file.name))) return reject("Unsupported file type in batch.", 400);
  const sources = files.map((file) => ({ name: file.name, file }));
  return created(await createBatchJob(env, session.sub, project, sources, options));
};

export const extractBatch = async (context: Context): Promise<Response> => {
  const { request, env } = context;
  const auth = await requireAnalysisSession(request, env);
  if (auth.error) return auth.error;
  const { session } = auth;
  if (!env.LAB_DB || !env.LAB_BUCKET) return reject("Lab storage unavailable.", 503);
  const payload = await bodyObject(request);
  if (!payload) return reject("Provide a JSON document selection.", 400);
  const implicit = personalProject(session.sub);
  const mode = String(payload.mode ?? "selected_documents");
  const selected = mode === "selected" || mode === "selected_documents";
  if (!selected && mode !== "all_unprocessed" && mode !== "all_unprocessed_documents") {
    return reject("Unsupported batch mode.", 400);
  }
  const ids = payload.documentIds ?? payload.document_ids;
  if (selected && (!Array.isArray(ids) || !ids.length || ids.length > 100 ||
      ids.some((v) => typeof v !== "string" || !v.trim()))) {
    return reject("Select between 1 and 100 document IDs.", 400);
  }
  const selectedIds: string[] = selected ? [...new Set(ids as string[])] : [];
  const project = payload.projectId ?? payload.project_id ??
    (selected ? await projectForAnalysis(env, session.sub, selectedIds[0]) : implicit);
  if (typeof project !== "string" || !await canUseProject(env, session.sub, project)) return reject("Project not found.", 404);
  const scope = selected ? "a.id IN (SELECT value FROM json_each(?))" :
    `a.status IN ('uploaded','parsed','pending','queued','failed','error') AND NOT EXISTS (
       SELECT 1 FROM lab_batch_items b WHERE b.owner_id = a.owner_id AND b.source_analysis_id = a.id
         AND b.status IN ('queued','running','completed')
     )`;
  const rows = await env.LAB_DB.prepare(
    `SELECT a.id, a.experiment_title AS name FROM lab_analyses a
       LEFT JOIN lab_project_analyses p ON p.analysis_id = a.id AND p.owner_id = a.owner_id
     WHERE a.owner_id = ? AND COALESCE(p.project_id, ?) = ? AND ${scope}
     ORDER BY a.created_at, a.id LIMIT 101`,
  ).bind(session.sub, implicit, project, ...(selected ? [JSON.stringify(selectedIds)] : []))
    .all<{id: string; name: string}>();
  if (selected && selectedIds.length !== rows.results.length) return reject("Document not found in this project.", 404);
  if (!rows.results.length) return reject("No unprocessed documents in this project.", 400);
  if (rows.results.length > 100) return reject("Select up to 100 documents at a time.", 400);
  const sources = selected ? selectedIds.map((id) => rows.results.find((row) => row.id === id)!) : rows.results;
  const options = readAnalysisOptions(new FormData());
  if (!options) return reject("Invalid analysis metadata.", 400);
  return created(await createBatchJob(env, session.sub, project, sources, options));
};

export function batchAction(action: "list" | "detail" | "cancel" | "retry" | "process"): PagesFunction<ChemVaultLabBindings> {
  return async (context) => {
    const { request, params, env } = context;
    const auth = await requireAnalysisSession(request, env);
    if (auth.error) return auth.error;
    const { session } = auth;
    if (!env.LAB_DB) return reject("Lab database unavailable.", 503);
    const owner = session.sub;
    if (action === "list") return Response.json(await listBatchJobs(env, owner));
    const id = String(params.id || "");
    const job = await getBatchJob(env, owner, id);
    if (!job || action === "detail") return responseFor(job);
    if (!env.LAB_BUCKET) return reject("Lab storage unavailable.", 503);
    if (action === "cancel") {
      const cancelled = await cancelBatchJob(env, owner, id);
      if (cancelled?.status !== "cancelled") return reject("This batch is already finished.", 409);
      return responseFor(cancelled);
    }
    if (action === "retry") {
      const payload = request.body ? await bodyObject(request) : {};
      const itemId = payload?.itemId ?? payload?.item_id;
      if (!payload || (itemId !== undefined && (typeof itemId !== "string" || !itemId))) {
        return reject("Invalid item selection.", 400);
      }
      if (!await retryBatchJob(env, owner, id, itemId as string | undefined)) return reject("No matching failed items to retry.", 409);
    } else if (job.status === "queued" || job.status === "running") {
      if (!job.items.length) return reject("Legacy batch has no saved items. Start a new batch.", 409);
      const next = await processNext(env, owner, id);
      if (next.rejection) return next.rejection;
    }
    return responseFor(await getBatchJob(env, owner, id));
  };
}
