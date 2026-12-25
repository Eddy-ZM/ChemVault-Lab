// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ensureExtractSchema, extractSchema, workspaceStorage } from "../src/db/extractSchema";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import { labDb } from "./helpers/labDb";

it("uses exactly the additive migration SQL in the standalone Pages bundle",()=>{
  const migrations=["0007_extract_batch","0008_extract_projects","0009_workspace_members"]
    .map(name=>readFileSync("migrations/"+name+".sql","utf8")).join("\n");
  const normalized=(s:string)=>s.replace(/^--.*$/gm,"").replace(/\s+/g," ").trim();
  expect(normalized(extractSchema.join(";\n")+";")).toBe(normalized(migrations));
  for (const sql of extractSchema) expect(sql).toMatch(/^CREATE (?:UNIQUE )?(?:TABLE|TRIGGER|INDEX) IF NOT EXISTS /);
});

it("cold starts on an existing Lab database, preserving owners and files even on concurrent first requests",async()=>{
  const db=labDb(6);
  await db.exec(`INSERT INTO lab_analyses VALUES ('a','user-system:owner','old','A','Type',1,'complete','out.xlsx','{}','source','{}');
  INSERT INTO lab_files VALUES ('f','a','user-system:owner','raw.csv','text/csv',22,'','old')`);
  const env={LAB_DB:db, JWT_SECRET:crypto.randomUUID()};
  const next=async()=>new Response("ok");
  const middleware=(token="")=>workspaceStorage({request:new Request("https://lab.example/api/projects",{headers:{Authorization:"Bearer "+token}}),env,next} as Parameters<typeof workspaceStorage>[0]);
  await middleware();
  const count=()=>db.prepare("SELECT count(*) as n FROM sqlite_master WHERE name='lab_projects'").first("n");
  expect(await count()).toBe(0);
  const token=await createSessionTokenForIdentity(env,{id:"user-system:owner",name:"example",provider:"user-system"});
  const replies=await Promise.all([middleware(token),middleware(token)]);
  expect(replies.map(r=>r.status)).toEqual([200,200]);
  expect(await count()).toBe(1);
  await ensureExtractSchema(db);
  const rows=await db.prepare("SELECT a.owner_id,f.file_name FROM lab_analyses a JOIN lab_files f ON f.analysis_id=a.id").all();
  expect(rows.results).toEqual([{owner_id:"user-system:owner",file_name:"raw.csv"}]);
  await ensureExtractSchema(labDb());
});
