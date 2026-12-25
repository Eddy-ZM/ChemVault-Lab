import { analyseAndPersist, analysisError } from "./localAnalysis";
import { analyseLabFiles } from "../analysis/pipeline";
import { requireSession } from "../auth/jwt";
import type { ChemVaultLabBindings } from "../db/bindings";
import { getFileExtension } from "../files/fileTypes";
import type { StoredAnalysisRecord } from "../files/types";
import { authorizeAnalysisUpload } from "../security/analysisUpload";
import { getBatchItem, type BatchDetail } from "../storage/batchJobs";
import { canUseProject } from "../storage/projects";
import { persistAnalysis } from "../storage/serverStore";
import { batchAction, extractBatch } from "./batch";
import { evidenceRoute } from "./documentEvidence";
import { readAnalysisOptions, requireLabRecord, requireLabRecords, toDocument, toJob, toReviewItems, toScientificDatabase } from "./extractCompat";
import { usageResponse } from "./labUsage";
import { createExport, listExports } from "./projectExports";
import { collectionRoute } from "./projects";

type Context = Parameters<PagesFunction<ChemVaultLabBindings>>[0];
type Row = Record<string, unknown>;

function failure(status: number, message: string, code?: string) {
  const defaults: Record<number, string> = {
    401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed",
    429: "rate_limited", 503: "service_unavailable",
  };
  return Response.json({ error: { code: code || defaults[status] || "request_failed", message, details: {} } }, { status });
}

function snake(row: Row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase()), value]));
}

function aliases<T extends Row>(row: T) {
  return { ...snake(row), ...row };
}

function summary(record: StoredAnalysisRecord) {
  const { labAnalysis: _analysis, downloads: _downloads, ...metadata } = toDocument(record);
  return aliases(metadata);
}

async function upload(context: Context) {
  const { request, env } = context;
  if (!request.headers.get("content-type")?.startsWith("multipart/form-data")) return failure(400, "Send a multipart document.");
  const verified = await authorizeAnalysisUpload(request, env);
  if (verified.error) return verified.error;
  const { session, form, files } = verified;
  const rejectUpload = async (status: number, message: string) => {
    await verified.releaseQuota();
    return failure(status, message);
  };
  if (files.length !== 1 || !getFileExtension(files[0].name)) return rejectUpload(400, "Select one supported file.");
  const options = readAnalysisOptions(form);
  if (!options?.projectId) return rejectUpload(400, "Valid metadata and project_id are required.");
  const extract = String(form.get("auto_extract") ?? form.get("autoExtract") ?? "false");
  if (!["true", "false", "0", "1"].includes(extract)) return rejectUpload(400, "Invalid auto_extract value.");
  // Parse-only clients never submit data to a model. Explicit extraction always uses the private queue.
  const autoExtract = extract === "true" || extract === "1";
  let result;
  try {
    if (autoExtract) {
      result = await analyseAndPersist(env, verified, options);
    } else {
      if (!await canUseProject(env, session.sub, options.projectId)) return rejectUpload(404, "Project not found.");
      result = await analyseLabFiles(files, options, { AI_PROVIDER: "heuristic", OCR_PROVIDER: "basic" });
      await persistAnalysis(env, result, files, session.sub, options.projectId);
    }
  } catch (err) {
    if (!autoExtract) await verified.releaseQuota();
    return analysisError(err);
  }
  const job = "lab-job-" + result.id;
  return Response.json(aliases({
    documentId: result.id, filename: files[0].name, status: "review_ready",
    parseJobId: job, extractionJobId: autoExtract ? job : null,
  }), { status: 201 });
}

async function extract(context: Context, source: StoredAnalysisRecord) {
  // SDK clients poll /jobs but have no Lab foreground runner. Process this
  // single item in the initiating request, outside the short waitUntil window.
  const request = new Request(context.request.url, {
    method: "POST",
    headers: {
      Authorization: context.request.headers.get("Authorization") || "",
      "X-Lab-Batch-Runner": "page", "Content-Type": "application/json",
    },
    body: JSON.stringify({ documentIds: [source.id], projectId: source.projectId }),
  });
  const queued = await extractBatch({ env: context.env, request });
  if (!queued.ok) return queued;
  const { batchJobId } = await queued.json<{batchJobId: string}>();
  const response = await batchAction("process")({ ...context, params: { id: batchJobId } });
  if (!response.ok) return response;
  const job = (await response.json<BatchDetail>()).items[0];
  return Response.json(aliases({
    jobId: job.id, status: job.status, estimatedCostUsd: null, batchJobId,
    documentId: source.id, resultId: job.resultId, error: job.error,
  }), { status: 201 });
}

function visibleRecords(record: StoredAnalysisRecord, includeUnapproved = false) {
  const data = toScientificDatabase([record]);
  const reviews = toReviewItems(record);
  const approved = new Set(reviews.filter((r) => r.status === "approved").map((r) => r.recordType + ":" + r.recordId));
  const visible = (type: string) => (row: {id: string; reviewStatus: string}) =>
    row.reviewStatus !== "rejected" && (includeUnapproved || (
      row.reviewStatus === "approved" && approved.has(type + ":" + row.id)
    ));
  const reviewSummary: Record<string, number> = { approved: 0, pending: 0, rejected: 0, needs_review: 0 };
  for (const review of reviews) reviewSummary[review.status] = (reviewSummary[review.status] || 0) + 1;
  return {
    documentId: record.id, includesUnapproved: includeUnapproved, reviewSummary,
    chemicalEntities: data.chemicalEntities.filter(visible("chemical_entity")),
    reactions: data.reactions.filter(visible("reaction")),
    measurements: data.measurements.filter(visible("measurement")),
  };
}

async function records(context: Context, category: string) {
  const { request, env } = context;
  const params = new URL(request.url).searchParams;
  const query = (params.get("q") || "").trim();
  if (query.length > 512) return failure(400, "Query too long.");
  const rows: Row[] = [];
  const collection = await requireLabRecords(request, env);
  if (collection.error) return collection.error;
  for (const record of collection.records) {
    const data = visibleRecords(record);
    const groups = [
      ["chemicals", "chemical_entity", data.chemicalEntities],
      ["reactions", "reaction", data.reactions],
      ["measurements", "measurement", data.measurements],
    ] as const;
    for (const [group, kind, items] of groups) {
      if (category !== "search" && category !== group) continue;
      for (const item of items) {
        const row = snake(item);
        if (category === "search") {
          const text = [row.name, row.raw_name, row.normalized_name, row.role, row.reaction_name, row.raw_yield_value,
            row.measurement_type, row.subject].join(" ").toLowerCase();
          if (!query || !text.includes(query.toLowerCase())) continue;
        }
        rows.push({ ...row, record_type: kind });
      }
    }
  }
  return Response.json(category === "search" ? aliases({ query, resultCount: rows.length, records: rows }) : rows);
}

async function exportsRoute(context: Context, id?: string, download?: string) {
  if (context.request.method === "POST") {
    const body = await context.request.clone().json<Row>().catch(() => null);
    if (!body || !(body.projectId || body.project_id) || body.includeUnapproved || body.include_unapproved) {
      return failure(400, "Select a project. Only approved records can be exported.");
    }
    return createExport(context);
  }
  const response = await listExports(context);
  if (!response.ok) return response;
  const entries = (await response.json<Row[]>()).filter((row) => row.recordScope === "approved");
  if (!id) return Response.json(entries.map(aliases));
  const row = entries.find((entry) => entry.id === id);
  if (!row) return failure(404, "Export not found.");
  // Both SDK clients expect JSON metadata from /download. The returned
  // same-origin URL requires the same Lab bearer session to fetch the bytes.
  return Response.json(aliases(download ? { ...row, exportId: id } : row));
}

function pathParts(url: URL) {
  const match = /^\/(?:api\/)?v1(?:\/(.*?))?\/?$/u.exec(url.pathname);
  if (!match?.[1]) return null;
  try {
    const parts = match[1].split("/").map((part) => decodeURIComponent(part));
    return parts.some((part) => !part || part === "." || part === ".." || /[\\/]/.test(part) ||
      /[\p{Cc}]/u.test(part)) ? null : parts;
  } catch {
    return null;
  }
}

async function route(context: Context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session?.sub) return failure(401, "A current ChemVault Lab session is required.");
  const missing = () => failure(404, "Unknown SDK endpoint.");
  const wrongMethod = () => failure(405, "Method not supported for this endpoint.");
  const url = new URL(request.url);
  const parts = pathParts(url);
  if (!parts || parts.length > 3) return missing();
  const [group, id, action] = parts;
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (!get && !post) return wrongMethod();
  if (!env.LAB_DB) return failure(503, "Lab storage unavailable.");
  if (group === "projects" && !action) {
    if (post && id) return wrongMethod();
    return collectionRoute("projects")({ ...context, params: id ? { id } : {} });
  }
  if (group === "documents") {
    if (!id) {
      if (post) return upload(context);
      const all = await requireLabRecords(request, env);
      return all.error || Response.json(all.records.map(summary));
    }
    if (action && !["status", "chunks", "records", "estimate", "extract"].includes(action)) return missing();
    if (post !== (action === "estimate" || action === "extract")) return wrongMethod();
    if (action === "chunks" || action === "estimate") {
      const response = await evidenceRoute(action)({ ...context, params: { id } });
      return !response.ok || action === "chunks" ? response : Response.json(aliases(await response.json<Row>()));
    }
    const { error, record } = await requireLabRecord(request, env, id);
    if (error) return error;
    if (action === "extract") return extract(context, record);
    if (action === "status") return Response.json(aliases({
      documentId: record.id, status: "review_ready", latestJob: toJob(record),
    }));
    if (action === "records") {
      const include = url.searchParams.get("include_unapproved") ?? url.searchParams.get("includeUnapproved");
      return Response.json(aliases(visibleRecords(record, include === "true" || include === "1")));
    }
    return Response.json(summary(record));
  }
  if (group === "jobs" && id && !action) {
    if (!get) return wrongMethod();
    if (id.startsWith("lab-job-")) {
      const { error, record } = await requireLabRecord(request, env, id.slice(8));
      return error || Response.json(aliases(toJob(record!)));
    }
    const job = await getBatchItem(env, session.sub, id);
    return job ? Response.json(aliases(job)) : failure(404, "Job not found.");
  }
  if (group === "exports" && (!action || action === "download")) {
    return post && id ? wrongMethod() : exportsRoute(context, id, action);
  }
  if (group === "records" && ["chemicals", "reactions", "measurements"].includes(id) && !action) {
    return get ? records(context, id) : wrongMethod();
  }
  if (group === "search" && !id) return get ? records(context, "search") : wrongMethod();
  if (group === "usage" && !id) return get ? usageResponse(request, env, "month") : wrongMethod();
  return missing();
}

export const sdkRequest: PagesFunction<ChemVaultLabBindings> = async (context) => {
  let response = await route(context);
  if (!response.ok) {
    const body = await response.clone().json<Row>().catch(() => null);
    if (typeof body?.error === "string") {
      const retry = response.headers.get("Retry-After");
      response = failure(response.status, body.error, typeof body.code === "string" ? body.code : undefined);
      if (retry) response.headers.set("Retry-After", retry);
    }
  }
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Vary", "Authorization");
  return response;
};
