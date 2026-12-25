import { assignProject } from "../../../../src/storage/projects";
import { requireLabRecord, toDocument } from "../../../../src/api/extractCompat";
import type { ChemVaultLabBindings } from "../../../../src/db/bindings";

export const onRequestGet: PagesFunction<ChemVaultLabBindings> = async ({ request, params, env }) => {
  const { error, session, record } = await requireLabRecord(request, env, String(params.id || ""));
  if (error) return error;
  return Response.json(toDocument(record, session));
};

export const onRequestPatch: PagesFunction<ChemVaultLabBindings> = async ({ request, params, env }) => {
  const { error, session, record } = await requireLabRecord(request, env, String(params.id || ""));
  if (error) return error;
  const body = await request.json<{projectId?:string}>().catch(()=>null);
  if (typeof body?.projectId !== "string" || !body.projectId) return Response.json({error:"Project required."},{status:400});
  if (!await assignProject(env,session.sub,record.id,body.projectId)) {
    return Response.json({error:"Project not found."},{status:404});
  }
  return Response.json(toDocument({...record,projectId:body.projectId},session));
};
