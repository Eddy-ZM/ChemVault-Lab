import { MODEL_NAME } from "../../../../src/ai/localQueue";
import { requireLabRecords } from "../../../../src/api/extractCompat";
import type { ChemVaultLabBindings } from "../../../../src/db/bindings";

export const onRequestGet: PagesFunction<ChemVaultLabBindings> = async ({ request, env }) => {
  const { error } = await requireLabRecords(request, env);
  if (error) return error;
  const now = new Date().toISOString();
  return Response.json({
    provider: "local",
    useOwnApiKey: false,
    hasOpenAiApiKey: false,
    maskedOpenAiApiKey: null,
    defaultModel: MODEL_NAME,
    fallbackModel: null,
    allowUserOpenAiKeys: false,
    createdAt: now,
    updatedAt: now,
  });
};

export const onRequestPatch: PagesFunction<ChemVaultLabBindings> = async ({ request, env }) => {
  const { error } = await requireLabRecords(request, env);
  if (error) return error;
  return Response.json({ error: "Lab AI settings are environment-managed." }, { status: 409 });
};
