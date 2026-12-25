import type { ChemVaultLabBindings } from "../db/bindings";
import { analysisWindow, getAnalysisQuota } from "../security/analysisQuota";
import { requireAnalysisSession } from "../security/analysisUpload";
import { analysisLimitsForPlan, BillingEntitlementError, resolveBillingEntitlements } from "../security/billingEntitlements";
import { personalProject, personalWorkspace } from "../storage/projects";

type MonthTotals = {
  documentsUsed: number;
  filesUsed: number;
  projectsUsed: number;
  sourceBytes: number;
  incompleteSources: number;
};

type RecentRecord = {
  id: string;
  documentId: string;
  projectId: string;
  workspaceId: string;
  createdAt: string;
  fileCount: number;
  status: string;
};

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function analysisQuota(env: ChemVaultLabBindings, db: D1Database, owner: string, now: number, eligible: boolean) {
  // A local session can still view its saved history. It cannot use the UK worker.
  const entitlement = eligible ? await resolveBillingEntitlements(env, owner)
    : { plan: "anonymous", source: "disabled", enforced: false } as const;
  const limits = analysisLimitsForPlan(entitlement.plan);
  const quota = limits.perDay ? await getAnalysisQuota(db, owner, now)
    : { limit: 0, remaining: 0, resetAt: analysisWindow(now).resetAt };
  return {
    plan: entitlement.source === "billing" ? entitlement.plan : null,
    effectivePlan: entitlement.plan,
    source: entitlement.source,
    billingEnforced: entitlement.enforced,
    perMinute: limits.perMinute,
    perDay: quota.limit,
    attempts: quota.limit - quota.remaining,
    remaining: quota.remaining,
    resetsAt: quota.resetAt,
  };
}

// The history table contains retained analyses, not a ledger of charges or API calls.
async function monthActivity(db: D1Database, owner: string, now: number) {
  const asOf = new Date(now).toISOString();
  const monthStart = asOf.slice(0, 7) + "-01T00:00:00.000Z";
  const scope = [
    "FROM lab_analyses a LEFT JOIN lab_project_analyses p ON p.owner_id=a.owner_id AND p.analysis_id=a.id",
    "WHERE a.owner_id=? AND julianday(a.created_at) BETWEEN julianday(?) AND julianday(?)",
  ].join(" ");
  const personal = personalProject(owner);
  const totals = await db.prepare(
    "SELECT COUNT(*) AS documentsUsed, COALESCE(SUM(a.file_count),0) AS filesUsed, " +
    "COUNT(DISTINCT COALESCE(p.project_id,?)) AS projectsUsed, " +
    "COALESCE(SUM((SELECT SUM(f.file_size) FROM lab_files f WHERE f.owner_id=a.owner_id AND f.analysis_id=a.id)),0) AS sourceBytes, " +
    "COALESCE(SUM(a.file_count != (SELECT COUNT(*) FROM lab_files f WHERE f.owner_id=a.owner_id AND f.analysis_id=a.id)),0) AS incompleteSources " +
    scope,
  ).bind(personal, owner, monthStart, asOf).first<MonthTotals>();
  if (!totals) throw new Error("Missing monthly aggregate");
  const recent = await db.prepare(
    "SELECT a.id, a.id AS documentId, COALESCE(p.project_id,?) AS projectId, " +
    "COALESCE((SELECT workspace_id FROM lab_projects WHERE id=p.project_id AND owner_id=a.owner_id),?) AS workspaceId, " +
    "a.created_at AS createdAt, a.file_count AS fileCount, a.status " + scope +
    " ORDER BY julianday(a.created_at) DESC, a.id LIMIT 20",
  ).bind(personal, personalWorkspace(owner), owner, monthStart, asOf).all<RecentRecord>();
  const { documentsUsed, filesUsed, projectsUsed, sourceBytes, incompleteSources } = totals;
  const bytes = incompleteSources ? null : sourceBytes;
  return {
    monthStart, asOf, documentsUsed, filesUsed, projectsUsed,
    sourceBytes: bytes,
    storageUsedMb: bytes === null ? null : bytes / (1024 * 1024),
    storageScope: "saved_source_files",
    recentRecords: recent.results,
  };
}

export async function usageResponse(
  request: Request, env: ChemVaultLabBindings, view: "month" | "subscription" | "developer",
) {
  const { session, error } = await requireAnalysisSession(request, env);
  if (!session?.sub) return json({ error: "Sign in to view usage." }, 401);
  if (!env.LAB_DB) return json({ error: "Usage storage is unavailable." }, 503);
  const now = Date.now();
  try {
    const quota = await analysisQuota(env, env.LAB_DB, session.sub, now, !error);
    if (view === "developer") {
      return json({
        available: false,
        message: "Lab tracks analysis limits separately. Developer API usage is unavailable.",
        requestsThisMonth: null, apiKeysActive: null, extractionJobsCreatedByApi: null,
        estimatedAiCostUsd: null, rateLimit: null, analysisQuota: quota,
      });
    }
    const usage = {
      ...await monthActivity(env.LAB_DB, session.sub, now),
      plan: quota.plan, analysisQuota: quota,
      filesLimit: null, remainingFiles: null, projectsLimit: null, documentsLimit: null,
      storageLimitMb: null, remainingStorageMb: null, estimatedCostUsedUsd: null,
      costLimitUsd: null, remainingCostUsd: null, platformEstimatedCostUsedUsd: null,
      ownKeyEstimatedCostUsedUsd: null, canExport: true, canBatchExtract: quota.perDay > 0,
    };
    if (view === "month") return json(usage);
    return json({
      subscription: null,
      planLimits: {
        plan: quota.plan, analysesPerDay: quota.perDay, analysesPerMinute: quota.perMinute,
        monthlyAiFileLimit: null, monthlyAiCostLimitUsd: null, maxProjects: null, maxDocuments: null,
        maxStorageMb: null, teamMembers: null, canUseOwnApiKey: false,
        canExport: usage.canExport, canBatchExtract: usage.canBatchExtract,
      },
      usage,
    });
  } catch (error) {
    if (error instanceof BillingEntitlementError) return json({ error: error.message, code: error.code }, error.status);
    return json({ error: "Usage could not be loaded." }, 503);
  }
}

export type MonthlyUsage = Awaited<ReturnType<typeof monthActivity>> & {
  analysisQuota: Awaited<ReturnType<typeof analysisQuota>>;
};
