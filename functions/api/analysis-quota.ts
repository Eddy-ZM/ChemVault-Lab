import type { ChemVaultLabBindings } from "../../src/db/bindings";
import { getAnalysisQuota } from "../../src/security/analysisQuota";
import { requireAnalysisSession } from "../../src/security/analysisUpload";

export const onRequestGet: PagesFunction<ChemVaultLabBindings> = async ({ request, env }) => {
  const { error, session } = await requireAnalysisSession(request, env);
  if (error) return error;
  const headers = { "Cache-Control": "private, no-store" };
  const quota = env.LAB_DB ? await getAnalysisQuota(env.LAB_DB, session.sub).catch(() => null) : null;
  if (!quota) return Response.json({ error: "Analysis quota is unavailable.", code: "QUOTA_UNAVAILABLE" }, { status: 503, headers });
  return Response.json({ quota }, { headers });
};
