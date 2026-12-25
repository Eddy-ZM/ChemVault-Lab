import { workerRequest } from "../../../src/ai/localQueue";
import type { ChemVaultLabBindings } from "../../../src/db/bindings";

export const onRequestPost: PagesFunction<ChemVaultLabBindings> = async ({ request, env }) => {
  try { return await workerRequest(request, env); }
  catch { return Response.json({error:"Extraction queue unavailable"}, {status:503}); }
};
