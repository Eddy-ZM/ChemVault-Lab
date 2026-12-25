import { extractBatch, uploadBatch } from "../../../../src/api/batch";
import type { ChemVaultLabBindings } from "../../../../src/db/bindings";

export const onRequestPost: PagesFunction<ChemVaultLabBindings> = async (context) => {
  if (context.request.headers.get("content-type")?.startsWith("multipart/form-data")) return uploadBatch(context);
  const response = await extractBatch(context);
  if (!response.ok) return response;
  const payload = await response.json<{ jobs: { documentId: string }[] }>();
  const jobs = payload.jobs.map((job) => ({
    job,
    estimatedCost: {
      documentId: job.documentId, estimatedInputTokens: null, estimatedOutputTokens: null,
      estimatedCostUsd: null, warning: "Lab does not provide a per-document price estimate.",
    },
  }));
  return Response.json({ ...payload, jobs }, { status: response.status });
};
