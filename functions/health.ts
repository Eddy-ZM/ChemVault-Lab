import type { ChemVaultLabBindings } from "../src/db/bindings";
import { hasWorkerHeartbeat, MODEL_NAME } from "../src/ai/localQueue";

export const onRequestGet: PagesFunction<ChemVaultLabBindings> = async ({ env }) =>
  Response.json({
    ok: true,
    service: "chemvault-lab",
    mergedFrom: "chemvault-extract",
    apiBase: "/api",
    runtime: {
      aiBinding: envHasAi(env),
      ocrProvider: "local",
      aiProvider: "local",
      extractionModel: MODEL_NAME,
      extractionWorkerConnected: env.LAB_DB ? await hasWorkerHeartbeat(env.LAB_DB).catch(() => false) : false,
      d1Binding: Boolean(env.LAB_DB),
      r2Binding: Boolean(env.LAB_BUCKET),
    },
  }, { headers: { "Cache-Control": "no-store" } });

function envHasAi(env?: ChemVaultLabBindings) {
  return Boolean(env?.AI?.toMarkdown);
}
