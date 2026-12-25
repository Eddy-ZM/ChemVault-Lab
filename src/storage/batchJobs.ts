import type { ChemVaultLabBindings } from "../db/bindings";
import type { AnalysisUserOptions } from "../files/types";

type BatchStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

interface BatchJobRow {
  id: string;
  owner_id: string;
  project_id: string | null;
  upload: number | null;
  status: BatchStatus;
  total_items: number;
  completed_items: number;
  failed_items: number;
  source_analysis_ids_json: string;
  error: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface BatchItemRow {
  id: string;
  batch_job_id: string;
  owner_id: string;
  project_id: string;
  position: number;
  source_analysis_id: string | null;
  output_id: string;
  file_name: string;
  file_type: string | null;
  options_json: string;
  status: BatchStatus;
  attempts: number;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface BatchSource {
  id?: string;
  name: string;
  file?: File;
}

function dbFor(env: ChemVaultLabBindings) {
  if (!env.LAB_DB) throw new Error("Lab database is not configured.");
  return env.LAB_DB;
}

function sourceIds(json: string): string[] {
  try {
    const ids = JSON.parse(json);
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

const jobsQuery = `SELECT j.*, i.project_id, (i.id IS NOT NULL AND i.source_analysis_id IS NULL) AS upload
  FROM lab_batch_jobs j LEFT JOIN lab_batch_items i
  ON i.batch_job_id = j.id AND i.owner_id = j.owner_id AND i.position = 0`;

function toBatchJob(row: BatchJobRow) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    projectId: row.project_id,
    workspaceId: null,
    userId: row.owner_id,
    type: row.upload ? "upload_parse" : "ai_extraction",
    status: row.status,
    totalItems: row.total_items,
    completedItems: row.completed_items,
    failedItems: row.failed_items,
    progress: row.total_items > 0 ? (row.completed_items + row.failed_items) / row.total_items : 0,
    error: row.error,
    retryCount: row.retry_count,
    sourceAnalysisIds: sourceIds(row.source_analysis_ids_json),
    // Lab has no per-batch token or price estimates.
    estimatedTotalCostUsd: null,
    estimatedInputTokens: null,
    estimatedOutputTokens: null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function toBatchItem(row: BatchItemRow) {
  return {
    id: row.id,
    batchJobId: row.batch_job_id,
    extractionJobId: row.id,
    documentId: row.source_analysis_id || row.output_id,
    resultId: row.status === "completed" ? row.output_id : null,
    fileName: row.file_name,
    jobType: row.source_analysis_id ? "ai_extraction" : "parse",
    attempts: row.attempts,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

export type PersistedBatchJob = ReturnType<typeof toBatchJob>;
export type BatchDetail = PersistedBatchJob & { items: ReturnType<typeof toBatchItem>[] };

function ownerPrefix(ownerId: string) {
  return `batches/${encodeURIComponent(ownerId)}/`;
}

export function batchSourceKey(ownerId: string, batchId: string, itemId: string) {
  return `${ownerPrefix(ownerId)}${batchId}/${itemId}`;
}

export async function createBatchJob(
  env: ChemVaultLabBindings,
  ownerId: string,
  projectId: string,
  sources: BatchSource[],
  options: AnalysisUserOptions,
): Promise<BatchDetail> {
  const db = dbFor(env);
  if (!sources.length) throw new Error("No documents selected.");
  const id = `lab-batch-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const staged: string[] = [];
  const items = [];
  try {
    for (const [index, source] of sources.entries()) {
      const itemId = `lab-item-${crypto.randomUUID()}`;
      if (source.file) {
        const key = batchSourceKey(ownerId, id, itemId);
        await env.LAB_BUCKET!.put(key, await source.file.arrayBuffer());
        staged.push(key);
      }
      items.push([itemId, index, source.id ?? null, crypto.randomUUID(), source.name, source.file?.type || null]);
    }
    // A single bound JSON array keeps D1 statement and parameter counts constant.
    await db.batch([
      db.prepare(
        `INSERT INTO lab_batch_jobs (id, owner_id, status, total_items, source_analysis_ids_json, created_at, updated_at)
         VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
      ).bind(id, ownerId, sources.length, JSON.stringify(sources.flatMap((s) => s.id ? [s.id] : [])), now, now),
      db.prepare(
        `INSERT INTO lab_batch_items
         (id, batch_job_id, owner_id, project_id, position, source_analysis_id, output_id,
          file_name, file_type, options_json, status, created_at, updated_at)
         SELECT json_extract(value,'$[0]'), ?, ?, ?, json_extract(value,'$[1]'), json_extract(value,'$[2]'),
                json_extract(value,'$[3]'), json_extract(value,'$[4]'), json_extract(value,'$[5]'), ?, 'queued', ?, ?
         FROM json_each(?)`,
      ).bind(id, ownerId, projectId, JSON.stringify(options), now, now, JSON.stringify(items)),
    ]);
  } catch (error) {
    // A transport error may follow a committed D1 transaction. Preserve any linked files.
    if (staged.length && !await db.prepare("SELECT id FROM lab_batch_jobs WHERE id=? AND owner_id=?").bind(id, ownerId).first()) {
      await env.LAB_BUCKET!.delete(staged);
    }
    throw error;
  }
  return (await getBatchJob(env, ownerId, id))!;
}

export async function listBatchJobs(env: ChemVaultLabBindings, ownerId: string) {
  const result = await dbFor(env).prepare(`${jobsQuery} WHERE j.owner_id = ? ORDER BY j.created_at DESC LIMIT 100`)
    .bind(ownerId).all<BatchJobRow>();
  return result.results.map(toBatchJob);
}

export async function getBatchJob(env: ChemVaultLabBindings, ownerId: string, id: string): Promise<BatchDetail | null> {
  const db = dbFor(env);
  const row = await db.prepare(`${jobsQuery} WHERE j.id = ? AND j.owner_id = ?`).bind(id, ownerId).first<BatchJobRow>();
  if (!row) return null;
  const items = await db.prepare("SELECT * FROM lab_batch_items WHERE batch_job_id = ? AND owner_id = ? ORDER BY position")
    .bind(id, ownerId).all<BatchItemRow>();
  return { ...toBatchJob(row), items: items.results.map(toBatchItem) };
}

export async function getBatchItem(env: ChemVaultLabBindings, ownerId: string, id: string) {
  const row = await dbFor(env).prepare("SELECT * FROM lab_batch_items WHERE id = ? AND owner_id = ?")
    .bind(id, ownerId).first<BatchItemRow>();
  return row ? toBatchItem(row) : null;
}

// A cancellation can win between the item claim and the quota reservation.
// Bind only to the current attempt. The caller releases an unlinked reservation.
export async function attachBatchReservation(env: ChemVaultLabBindings, item: BatchItemRow, reservationId: string) {
  const result = await dbFor(env).prepare(
    `INSERT INTO lab_batch_reservations (item_id, reservation_id)
     SELECT i.id, r.id FROM lab_batch_items i JOIN lab_analysis_rate_limits r ON r.owner_id = i.owner_id
     WHERE i.id = ? AND i.owner_id = ? AND i.status = 'running' AND i.attempts = ?
       AND r.id = ? AND r.id GLOB 'analysis-reservation:*'`,
  ).bind(item.id, item.owner_id, item.attempts, reservationId).run();
  return result.meta.changes === 1;
}

// Run inside the transaction that changed status. Completed analyses keep their
// charge. Abandoned attempts are refunded even if the original request died.
function settleReservations(db: D1Database, owner: string, batch: string) {
  return [
    db.prepare(
      `DELETE FROM lab_analysis_rate_limits WHERE owner_id = ? AND id IN (
         SELECT r.reservation_id FROM lab_batch_reservations r JOIN lab_batch_items i ON i.id = r.item_id
         WHERE i.owner_id = ? AND i.batch_job_id = ? AND i.status IN ('cancelled','failed','queued')
       )`,
    ).bind(owner, owner, batch),
    db.prepare(
      `DELETE FROM lab_batch_reservations WHERE item_id IN (
         SELECT id FROM lab_batch_items WHERE owner_id = ? AND batch_job_id = ? AND status <> 'running'
       )`,
    ).bind(owner, batch),
  ];
}

// Keep the aggregate consistent in the same D1 transaction as each item change.
function refreshJob(db: D1Database, id: string, ownerId: string, now: string) {
  return db.prepare(
    `WITH counts AS (
       SELECT COUNT(*) AS total, SUM(status = 'completed') AS done, SUM(status = 'failed') AS failed,
              SUM(status = 'running') AS running
       FROM lab_batch_items WHERE batch_job_id = ? AND owner_id = ?
     )
     UPDATE lab_batch_jobs SET
       completed_items = counts.done, failed_items = counts.failed,
       status = CASE WHEN counts.done = counts.total THEN 'completed'
                     WHEN counts.done + counts.failed = counts.total THEN 'failed'
                     WHEN counts.done + counts.failed + counts.running > 0 THEN 'running' ELSE 'queued' END,
       error = CASE WHEN counts.failed > 0 THEN 'One or more analyses failed.' ELSE NULL END,
       completed_at = CASE WHEN counts.done + counts.failed = counts.total THEN ? ELSE NULL END, updated_at = ?
     FROM counts WHERE id = ? AND owner_id = ? AND counts.total > 0 AND status IN ('queued', 'running')`,
  ).bind(id, ownerId, now, now, id, ownerId);
}

export async function claimBatchItem(env: ChemVaultLabBindings, ownerId: string, id: string) {
  const db = dbFor(env);
  const now = new Date().toISOString();
  // A disconnected request may have died after claiming work. Do not silently spend
  // another analysis allowance. Make the item explicitly retryable instead.
  const stale = new Date(Date.now() - 10 * 60_000).toISOString();
  const [recovered, , claim] = await db.batch<BatchItemRow>([
    db.prepare(
      `UPDATE lab_batch_items SET status = 'completed', error = NULL, completed_at = ?, updated_at = ?
       WHERE batch_job_id = ? AND owner_id = ? AND status = 'running' AND updated_at < ?
         AND EXISTS (SELECT 1 FROM lab_analyses a WHERE a.id=lab_batch_items.output_id AND a.owner_id=lab_batch_items.owner_id)
       RETURNING *`,
    ).bind(now, now, id, ownerId, stale),
    db.prepare(
      `UPDATE lab_batch_items SET status = 'failed', error = 'Processing was interrupted. Retry this file.',
       completed_at = ?, updated_at = ?
       WHERE batch_job_id = ? AND owner_id = ? AND status = 'running' AND updated_at < ?`,
    ).bind(now, now, id, ownerId, stale),
    db.prepare(
      `UPDATE lab_batch_items SET status = 'running', attempts = attempts + 1, updated_at = ?
       WHERE id = (SELECT id FROM lab_batch_items WHERE batch_job_id = ? AND owner_id = ?
         AND status = 'queued' ORDER BY position LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM lab_batch_items WHERE batch_job_id = ? AND owner_id = ? AND status = 'running')
       AND EXISTS (SELECT 1 FROM lab_batch_jobs WHERE id = ? AND owner_id = ? AND status IN ('running','queued'))
       RETURNING *`,
    ).bind(now, id, ownerId, id, ownerId, id, ownerId),
    ...settleReservations(db, ownerId, id),
    refreshJob(db, id, ownerId, now),
  ]);
  for (const item of recovered.results) {
    if (!item.source_analysis_id) await env.LAB_BUCKET!.delete(batchSourceKey(ownerId, id, item.id)).catch(() => undefined);
  }
  return claim.results[0] ?? null;
}

export async function finishBatchItem(
  env: ChemVaultLabBindings, item: BatchItemRow, status: "completed" | "failed" | "queued", error: string | null,
) {
  const db = dbFor(env);
  const now = new Date().toISOString();
  const [write] = await db.batch([
    db.prepare(
      `UPDATE lab_batch_items SET status = ?, error = ?, completed_at = ?, updated_at = ?
       WHERE id = ? AND owner_id = ? AND status = 'running' AND attempts = ?`,
    ).bind(status, error, status === "queued" ? null : now, now, item.id, item.owner_id, item.attempts),
    ...settleReservations(db, item.owner_id, item.batch_job_id),
    refreshJob(db, item.batch_job_id, item.owner_id, now),
  ]);
  return write.meta.changes === 1;
}

export async function cancelBatchJob(env: ChemVaultLabBindings, ownerId: string, id: string) {
  const db = dbFor(env);
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(
      `UPDATE lab_batch_jobs SET status = 'cancelled', updated_at = ?, completed_at = ?
       WHERE id = ? AND owner_id = ? AND status IN ('queued','running')`,
    ).bind(now, now, id, ownerId),
    db.prepare(
      `UPDATE lab_batch_items SET status = 'cancelled', updated_at = ?, completed_at = ?
       WHERE batch_job_id = ? AND owner_id = ? AND status IN ('queued','running')`,
    ).bind(now, now, id, ownerId),
    ...settleReservations(db, ownerId, id),
  ]);
  const job = await getBatchJob(env, ownerId, id);
  if (job?.status === "cancelled" && job.type === "upload_parse") {
    const keys = job.items.map((i) => batchSourceKey(ownerId, id, i.id));
    if (keys.length) await env.LAB_BUCKET!.delete(keys);
  }
  return job;
}

export async function retryBatchJob(env: ChemVaultLabBindings, ownerId: string, id: string, itemId?: string) {
  const db = dbFor(env);
  const now = new Date().toISOString();
  const [write] = await db.batch([
    db.prepare(
      `UPDATE lab_batch_jobs SET retry_count = retry_count + 1, status = 'queued', completed_at = NULL, updated_at = ?
       WHERE id = ? AND owner_id = ? AND status = 'failed'
         AND EXISTS (SELECT 1 FROM lab_batch_items WHERE batch_job_id = ? AND owner_id = ?
           AND status = 'failed' AND (? IS NULL OR id = ?))`,
    ).bind(now, id, ownerId, id, ownerId, itemId ?? null, itemId ?? null),
    db.prepare(
      `UPDATE lab_batch_items SET status = 'queued', completed_at = NULL, error = NULL, updated_at = ?
       WHERE batch_job_id = ? AND owner_id = ? AND status = 'failed' AND (? IS NULL OR id = ?) AND changes() = 1`,
    ).bind(now, id, ownerId, itemId ?? null, itemId ?? null),
    refreshJob(db, id, ownerId, now),
  ]);
  return write.meta.changes === 1;
}

export async function exportBatchData(env: ChemVaultLabBindings, ownerId: string) {
  const db = dbFor(env);
  const jobs = await db.prepare(`${jobsQuery} WHERE j.owner_id = ?`).bind(ownerId).all<BatchJobRow>();
  const items = await db.prepare("SELECT * FROM lab_batch_items WHERE owner_id = ?").bind(ownerId).all<BatchItemRow>();
  return { batchJobs: jobs.results, batchItems: items.results };
}

export async function deleteBatchData(env: ChemVaultLabBindings, ownerId: string) {
  const db = dbFor(env);
  if (!env.LAB_BUCKET) throw new Error("Lab storage is not configured.");
  const prefix = ownerPrefix(ownerId);
  let cursor: string | undefined;
  do {
    const page = await env.LAB_BUCKET.list({ prefix, cursor });
    if (page.objects.length) await env.LAB_BUCKET.delete(page.objects.map((obj) => obj.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  await db.batch([
    db.prepare(
      `DELETE FROM lab_analysis_rate_limits WHERE owner_id = ? AND id IN (
         SELECT r.reservation_id FROM lab_batch_reservations r JOIN lab_batch_items i ON i.id = r.item_id
         WHERE i.owner_id = ? AND i.status = 'running'
       )`,
    ).bind(ownerId, ownerId),
    db.prepare("DELETE FROM lab_batch_items WHERE owner_id = ?").bind(ownerId),
    db.prepare("DELETE FROM lab_batch_jobs WHERE owner_id = ?").bind(ownerId),
  ]);
}
