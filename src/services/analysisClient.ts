import type { AnalysisPipelineResult, AnalysisUserOptions } from "../files/types";
import { fetchWithAuth } from "../auth/client";

interface RemoteAnalyseResponse {
  id: string;
  createdAt: string;
  fileCount: number;
  analysis: AnalysisPipelineResult["analysis"];
  markdown: string;
  latex: string;
  excelFilename: string;
  stages: AnalysisPipelineResult["stages"];
  provider: string;
  downloads?: {
    xlsx?: string;
    json?: string;
    markdown?: string;
    latex?: string;
  };
}

export class SignInRequired extends Error {}
export const dailyLimitMessage = "Daily limit reached. Try again after midnight UK time.";
export const imageLimitMessage = "Include at most one image (PNG, JPEG or WebP) up to 6 MiB, 4,000,000 pixels in total and 4,096 pixels per side.";

function analysisError(status: number, code?: string, message?: string) {
  if (status === 401) return new SignInRequired("Sign in again to start an analysis.");
  if (code === "REGISTERED_ACCOUNT_REQUIRED") return new SignInRequired("Sign in with a registered ChemVault account to start an analysis.");
  if (code === "ANALYSIS_DAILY_QUOTA_EXCEEDED") {
    return new Error(dailyLimitMessage);
  }
  if (code === "LOCAL_AI_BUSY" || status === 409) {
    return new Error("The analysis server is busy. Wait for any current analysis to finish, then try again.");
  }
  if (status === 429) return new Error("Too many requests. Wait a minute, then try again.");
  if (code === "LOCAL_AI_UNAVAILABLE" || status === 503) {
    return new Error("Analysis is temporarily unavailable. Please try again in a few minutes.");
  }
  if (code === "LOCAL_AI_TIMEOUT" || status === 504) {
    return new Error("Analysis took too long. Try a smaller selection of files.");
  }
  if (code === "LOCAL_AI_INPUT" || status === 422) {
    return new Error(`Use readable text or convert a scanned page to an image. ${imageLimitMessage} For example, resize a 4000 × 3000 photo to 2000 × 1500.`);
  }
  return new Error(status < 500 && message ? message : "Analysis failed. Check your files and try again.");
}

export async function runAnalysis(files: File[], options: AnalysisUserOptions): Promise<AnalysisPipelineResult & { remote: boolean }> {
  const remote = await remoteAnalysis(files, options);
  return { ...remote, remote: true };
}

async function remoteAnalysis(files: File[], options: AnalysisUserOptions): Promise<AnalysisPipelineResult> {
  const form = new FormData();
  files.forEach((file) => form.append("files", file));
  form.append("metadata", JSON.stringify(options));

  let response: Response;
  try {
    response = await fetchWithAuth("/api/analyse", {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(250_000),
    });
  } catch {
    throw new Error("No response from Lab. Check your connection and analysis history before retrying.");
  }

  const payload = (await response.json().catch(() => null)) as (RemoteAnalyseResponse & { error?: string; message?: string; code?: string }) | null;
  if (!response.ok || !payload?.id || typeof payload.excelFilename !== "string") {
    throw analysisError(response.status, payload?.code, payload?.error || payload?.message);
  }

  return {
    id: payload.id,
    filenameSlug: payload.excelFilename.replace(/^chemvault_lab_/, "").replace(/_\d{4}-\d{2}-\d{2}\.xlsx$/, ""),
    createdAt: payload.createdAt,
    fileCount: payload.fileCount,
    parsedBlocks: [],
    analysis: payload.analysis,
    markdown: payload.markdown,
    latex: payload.latex,
    excelFilename: payload.excelFilename,
    stages: payload.stages,
    provider: payload.provider,
  };
}
