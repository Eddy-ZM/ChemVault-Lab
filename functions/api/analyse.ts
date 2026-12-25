import { analyseAndPersist, analysisError, validOptions } from "../../src/api/localAnalysis";
import type { ChemVaultLabBindings } from "../../src/db/bindings";
import type { AnalysisUserOptions } from "../../src/files/types";
import { deliverOutboxEvents, enqueueAnalysisCompletedEvent } from "../../src/events/outbox";
import { recordProductEvent } from "../../src/analytics/events";
import { publishAnalysisArtifactsToFiles } from "../../src/integrations/filesArtifacts";
import { authorizeAnalysisUpload } from "../../src/security/analysisUpload";

export const onRequestPost: PagesFunction<ChemVaultLabBindings> = async ({ request, env }) => {
  const requestStartedAt = Date.now();
  let analyticsSubjectId: string | null = null;
  let analyticsFileCount = 0;
  try {
    const upload = await authorizeAnalysisUpload(request, env);
    if (upload.error) return upload.error;
    const { files, form, session } = upload;
    analyticsFileCount = files.length;
    const metadataRaw = String(form.get("metadata") || "{}");
    const metadata = parseMetadata(metadataRaw);
    if (!validOptions(metadata)) {
      await upload.releaseQuota();
      return Response.json({ error: "metadata must be valid JSON." }, { status: 400 });
    }
    const projectId = String(form.get("projectId") || form.get("project_id") || metadata.projectId || "").trim();
    metadata.projectId = projectId;
    analyticsSubjectId = session.sub;

    const result = await analyseAndPersist(env, upload, metadata);
    const artifactWriteback = await publishAnalysisArtifactsToFiles({
      env,
      result,
      options: metadata,
      userId: session.sub,
      userEmail: session.email,
    });
    await enqueueAnalysisCompletedEvent(env, result, session.sub);
    await deliverOutboxEvents(env, 5);
    await recordProductEvent(env, {
      eventName: "analysis_completed",
      subjectId: session.sub,
      properties: {
        fileCount: result.fileCount,
        provider: result.provider,
        source: metadata.sourceFileId ? "files" : "direct",
        artifactsWritten: artifactWriteback.filter((item) => item.status === "completed").length,
        artifactWritebackFailures: artifactWriteback.filter((item) => item.status === "failed").length,
        durationMs: Date.now() - requestStartedAt,
      },
      occurredAt: result.createdAt,
    });

    return Response.json({
      id: result.id,
      createdAt: result.createdAt,
      fileCount: result.fileCount,
      analysis: result.analysis,
      markdown: result.markdown,
      latex: result.latex,
      excelFilename: result.excelFilename,
      stages: result.stages,
      provider: result.provider,
      quota: upload.quota,
      artifactWriteback,
      downloads: {
        xlsx: `/api/download/${result.id}/xlsx`,
        json: `/api/download/${result.id}/json`,
        markdown: `/api/download/${result.id}/markdown`,
        latex: `/api/download/${result.id}/latex`,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown analysis error";
    if (analyticsSubjectId) {
      await recordProductEvent(env, {
        eventName: "analysis_failed",
        subjectId: analyticsSubjectId,
        properties: {
          fileCount: analyticsFileCount,
          durationMs: Date.now() - requestStartedAt,
          failureCategory: classifyFailure(message),
        },
      }).catch(() => false);
    }
    return analysisError(error);
  }
};

function classifyFailure(message: string) {
  const normalized = message.toLowerCase();
  if (/timeout|timed out|abort/.test(normalized)) return "timeout";
  if (/ocr|image|pdf|docx|xlsx|parse/.test(normalized)) return "input_processing";
  if (/provider|openai|deepseek|model|ai/.test(normalized)) return "ai_provider";
  if (/database|bucket|storage|persist/.test(normalized)) return "persistence";
  return "unknown";
}

function parseMetadata(metadataRaw: string): AnalysisUserOptions | null {
  try {
    return JSON.parse(metadataRaw) as AnalysisUserOptions;
  } catch {
    return null;
  }
}
