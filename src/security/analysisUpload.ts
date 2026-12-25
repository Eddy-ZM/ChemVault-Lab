import { requireSession } from "../auth/jwt";
import type { ChemVaultLabBindings } from "../db/bindings";
import { analysisWindow, reserveAnalysisQuota, type AnalysisQuota } from "./analysisQuota";
import {
  analysisLimitsForPlan,
  BillingEntitlementError,
  resolveBillingEntitlements,
  type AnalysisPlanLimits,
} from "./billingEntitlements";

export const ANALYSIS_MAX_FILES = 12;
export const ANALYSIS_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const ANALYSIS_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const ANALYSIS_MAX_REQUEST_BYTES = 55 * 1024 * 1024;

type VerifiedSession = NonNullable<Awaited<ReturnType<typeof requireSession>>>;
type UploadScope = "analysis" | "batch-upload";

export type AuthorizedAnalysisUpload = {
  error: null;
  session: VerifiedSession;
  form: FormData;
  files: File[];
  quota: AnalysisQuota;
  releaseQuota: () => Promise<void>;
};

export type RejectedAnalysisUpload = {
  error: Response;
  session: VerifiedSession | null;
  form: null;
  files: [];
};

export async function requireAnalysisSession(request: Request, env: ChemVaultLabBindings) {
  const session = await requireSession(request, env);
  if (!session || !Number.isSafeInteger(session.exp) || session.exp <= Math.floor(Date.now() / 1000)) {
    return rejected("Sign in to ChemVault Lab before analysing files.", 401);
  }
  if (session.provider !== "user-system" || typeof session.sub !== "string" || !/^user-system:\S+$/.test(session.sub)) {
    return rejected("Use a registered ChemVault account for analysis.", 403, session, {}, "REGISTERED_ACCOUNT_REQUIRED");
  }
  return { error: null, session };
}

export async function authorizeAnalysisUpload(
  request: Request,
  env: ChemVaultLabBindings,
  scope: UploadScope = "analysis",
): Promise<AuthorizedAnalysisUpload | RejectedAnalysisUpload> {
  const auth = await requireAnalysisSession(request, env);
  if (auth.error) return auth;
  const session = auth.session;
  if (!env.LAB_DB || !env.LAB_BUCKET) {
    return rejected("ChemVault Lab storage is temporarily unavailable. No files were accepted.", 503, session);
  }

  let limits: AnalysisPlanLimits;
  try {
    const billing = await resolveBillingEntitlements(env, session.sub);
    limits = analysisLimitsForPlan(billing.plan);
  } catch (error) {
    if (error instanceof BillingEntitlementError) return rejected(error.message, error.status, session, {}, error.code);
    return rejected("Billing entitlement service is unavailable.", 503, session, {}, "BILLING_UNAVAILABLE");
  }

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > ANALYSIS_MAX_REQUEST_BYTES) {
    return rejected("The upload request exceeds the 55 MB limit.", 413, session);
  }

  const rateLimit = await consumeAnalysisRateLimit(env.LAB_DB, session.sub, limits, Date.now(), scope).catch(() => null);
  if (!rateLimit) return rejected("Analysis quota is unavailable. Try again later.", 503, session, {}, "QUOTA_UNAVAILABLE");
  if (rateLimit.allowed === false) {
    return rejected(
      rateLimit.scope === "daily"
        ? "Daily analysis quota reached. Try again after midnight UK time."
        : `Analysis rate limit reached. Try again in ${rateLimit.retryAfterSeconds} seconds.`,
      429,
      session,
      { "Retry-After": String(rateLimit.retryAfterSeconds) },
      rateLimit.scope === "daily" ? "ANALYSIS_DAILY_QUOTA_EXCEEDED" : "ANALYSIS_RATE_LIMITED",
      rateLimit.scope === "daily" ? rateLimit.quota : undefined,
    );
  }

  const form = await request.formData().catch(() => null);
  if (!form) {
    await rateLimit.releaseQuota();
    return rejected("Expected a multipart file upload.", 400, session);
  }
  const files = form.getAll("files").filter((value): value is File => value instanceof File);
  const singleFile = form.get("file");
  if (singleFile instanceof File && !files.includes(singleFile)) files.push(singleFile);
  const validationError = validateAnalysisFiles(files);
  if (validationError) {
    await rateLimit.releaseQuota();
    return rejected(validationError, 413, session);
  }
  return { error: null, session, form, files, quota: rateLimit.quota, releaseQuota: rateLimit.releaseQuota };
}

export function validateAnalysisFiles(files: Pick<File, "name" | "size">[]): string | null {
  if (files.length === 0) return "At least one file is required.";
  if (files.length > ANALYSIS_MAX_FILES) return `Upload at most ${ANALYSIS_MAX_FILES} files per analysis.`;
  let totalBytes = 0;
  for (const file of files) {
    if (file.size <= 0) return `${file.name || "A file"} is empty.`;
    if (file.size > ANALYSIS_MAX_FILE_BYTES) return `${file.name || "A file"} exceeds the 20 MB file limit.`;
    totalBytes += file.size;
  }
  if (totalBytes > ANALYSIS_MAX_TOTAL_BYTES) return "The selected files exceed the 50 MB total limit.";
  return null;
}

export function analysisMinuteBucket(now = Date.now()) {
  return new Date(Math.floor(now / 60_000) * 60_000).toISOString();
}

export function analysisDayBucket(now = Date.now()) {
  return analysisWindow(now).start;
}

export async function consumeAnalysisRateLimit(
  db: D1Database, ownerId: string, limits: AnalysisPlanLimits, now = Date.now(), scope: UploadScope = "analysis",
) {
  const windowStart = analysisMinuteBucket(now);
  // Only the server-side staging endpoint selects this bucket. All actual
  // analyses, including every batch item and retry, share the original limiter.
  const bucket = scope === "batch-upload" ? "batch-upload" : "minute";
  const minuteCount = await incrementUsageBucket(db, `${ownerId}:${bucket}:${windowStart}`, ownerId, windowStart);
  const minuteRetry = Math.max(1, 60 - Math.floor((now % 60_000) / 1000));
  if (minuteCount > limits.perMinute) return { allowed: false as const, scope: "minute" as const, retryAfterSeconds: minuteRetry };

  await db
    .prepare("DELETE FROM lab_analysis_rate_limits WHERE window_start < ?")
    .bind(new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString())
    .run();
  const reservation = await reserveAnalysisQuota(db, ownerId, now);
  if (reservation.allowed === false) return { ...reservation, scope: "daily" as const };
  return { ...reservation, scope: null, retryAfterSeconds: 0 };
}

async function incrementUsageBucket(db: D1Database, id: string, ownerId: string, windowStart: string) {
  const row = await db
    .prepare(
      `INSERT INTO lab_analysis_rate_limits (id, owner_id, window_start, request_count)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(id) DO UPDATE SET request_count = request_count + 1
       RETURNING request_count`,
    )
    .bind(id, ownerId, windowStart)
    .first<{ request_count: number }>();
  if (!row || !Number.isSafeInteger(row.request_count) || row.request_count < 1) throw new Error("Invalid analysis rate limit");
  return row.request_count;
}

function rejected(
  message: string,
  status: number,
  session: VerifiedSession | null = null,
  headers: HeadersInit = {},
  code = "ANALYSIS_UPLOAD_REJECTED",
  quota?: AnalysisQuota,
): RejectedAnalysisUpload {
  return {
    error: Response.json({ error: message, code, quota }, { status, headers: { "Cache-Control": "no-store", ...headers } }),
    session,
    form: null,
    files: [],
  };
}
