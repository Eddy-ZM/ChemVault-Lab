import { analyseLabFiles } from "../analysis/pipeline";
import { LocalFailure, requestExtraction } from "../ai/localQueue";
import type { ChemVaultLabBindings } from "../db/bindings";
import type { AnalysisUserOptions } from "../files/types";
import type { AuthorizedAnalysisUpload } from "../security/analysisUpload";
import { canUseProject } from "../storage/projects";
import { persistAnalysis } from "../storage/serverStore";

export function validOptions(value: unknown): value is AnalysisUserOptions {
  if (!value || Array.isArray(value) || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return ["courseName", "experimentName", "experimentDate", "operatorName", "sourceFileId", "projectId"]
    .every(k => obj[k] == null || typeof obj[k] === "string");
}

export async function runLocalAnalysis(env: ChemVaultLabBindings, owner: string, files: File[], options: AnalysisUserOptions) {
  const { LAB_DB, LAB_BUCKET } = env;
  if (!LAB_DB || !LAB_BUCKET) throw new LocalFailure("LOCAL_AI_UNAVAILABLE");
  if (!validOptions(options)) throw new LocalFailure("LOCAL_AI_INPUT");
  // Never forward cloud provider settings, including legacy dashboard credentials.
  return analyseLabFiles(files, options, {
    AI_PROVIDER: "local", OCR_PROVIDER: "local",
    localExtract: payload => requestExtraction({LAB_DB, LAB_BUCKET}, owner, payload),
  });
}

export async function analyseAndPersist(env: ChemVaultLabBindings, upload: AuthorizedAnalysisUpload, options: AnalysisUserOptions) {
  try {
    const owner = upload.session.sub;
    if (options.projectId && !(await canUseProject(env,owner,options.projectId))) {
      throw new ProjectNotFound();
    }
    const result = await runLocalAnalysis(env, owner, upload.files, options);
    await persistAnalysis(env, result, upload.files, owner, options.projectId);
    return result;
  } catch (err) {
    await upload.releaseQuota();
    throw err;
  }
}

class ProjectNotFound extends Error {}

export function analysisError(error: unknown) {
  if (error instanceof ProjectNotFound) return Response.json({error:"Project not found."}, {status:404});
  if (error instanceof LocalFailure) return error.response();
  return Response.json({ error: "Analysis could not be completed. Please try again." }, {status: 500});
}
