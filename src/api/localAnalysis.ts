import { analyseLabFiles } from "../analysis/pipeline";
import { LocalFailure, requestExtraction } from "../ai/localQueue";
import type { ChemVaultLabBindings } from "../db/bindings";
import type { AnalysisUserOptions } from "../files/types";
import type { AuthorizedAnalysisUpload } from "../security/analysisUpload";
import { persistAnalysis } from "../storage/serverStore";

export function validOptions(value: unknown): value is AnalysisUserOptions {
  if (!value || Array.isArray(value) || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return ["courseName", "experimentName", "experimentDate", "operatorName", "sourceFileId"]
    .every(k => obj[k] == null || typeof obj[k] === "string");
}

export async function analyseAndPersist(env: ChemVaultLabBindings, upload: AuthorizedAnalysisUpload, options: AnalysisUserOptions) {
  const { LAB_DB, LAB_BUCKET } = env;
  try {
    if (!LAB_DB || !LAB_BUCKET) throw new LocalFailure("LOCAL_AI_UNAVAILABLE");
    if (!validOptions(options)) throw new LocalFailure("LOCAL_AI_INPUT");
    // This is the only production analysis path. Legacy dashboard provider variables
    // are deliberately not passed through and cannot enable a cloud fallback.
    const result = await analyseLabFiles(upload.files, options, {
      AI_PROVIDER: "local", OCR_PROVIDER: "local",
      localExtract: payload => requestExtraction({LAB_DB, LAB_BUCKET}, upload.session.sub, payload),
    });
    await persistAnalysis(env, result, upload.files, upload.session.sub);
    return result;
  } catch (err) {
    await upload.releaseQuota();
    throw err;
  }
}

export function analysisError(error: unknown) {
  if (error instanceof LocalFailure) return error.response();
  return Response.json({ error: "Analysis could not be completed. Please try again." }, {status: 500});
}
