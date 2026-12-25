import { requireLabRecord, toJob } from "../../../../src/api/extractCompat";
import { requireSession } from "../../../../src/auth/jwt";
import type { ChemVaultLabBindings } from "../../../../src/db/bindings";
import { getBatchItem } from "../../../../src/storage/batchJobs";

export const onRequestGet: PagesFunction<ChemVaultLabBindings> = async ({ request, params, env }) => {
  const id = String(params.id || "");
  if (id.startsWith("lab-job-")) {
    const { error, record } = await requireLabRecord(request, env, id.slice("lab-job-".length));
    if (error) return error;
    return Response.json(toJob(record));
  }
  const session = await requireSession(request, env);
  if (!session) return Response.json({ error: "Sign in to ChemVault Lab first." }, { status: 401 });
  const job = await getBatchItem(env, session.sub, id);
  return job ? Response.json(job) : Response.json({ error: "Job not found." }, { status: 404 });
};
