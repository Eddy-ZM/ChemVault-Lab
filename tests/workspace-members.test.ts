import { onRequestGet as workspaceDetails } from "../functions/api/workspaces/[id]";
import { onRequestGet as documents } from "../functions/api/documents";
// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { onRequestGet as members } from "../functions/api/workspaces/[id]/members/index";
import { onRequestPost as invite, onRequestGet as invites } from "../functions/api/workspaces/[id]/invites/index";
import { onRequestDelete as remove, onRequestPatch as edit } from "../functions/api/workspaces/[id]/members/[memberId]/index";
import { onRequestPost as accept } from "../functions/api/workspaces/invites/[inviteId]/accept/index";
import { createSessionTokenForIdentity } from "../src/auth/jwt";
import type { ChemVaultLabBindings } from "../src/db/bindings";
import { labDb } from "./helpers/labDb";

type Route = PagesFunction<ChemVaultLabBindings>;
let env: ChemVaultLabBindings;
interface Options {
  who?: string;
  mail?: string;
  local?: boolean;
  space?: string;
  id?: string;
  body?: object;
}

async function call(route: Route, options: Options = {}) {
  const { who = "owner", local = false, space = "shared", id = "", body } = options;
  const method = route === members || route === invites || route === workspaceDetails || route === documents ? "GET" : route === edit ? "PATCH" : route === remove ? "DELETE" : "POST";
  const token = who && await createSessionTokenForIdentity(env, {
    id: who, name: who, email: options.mail ?? who + "@example.org", provider: local ? "lab-local" : "user-system",
  });
  const request = new Request("https://request.example/api", {
    method, headers: { Authorization: token ? "Bearer " + token : "", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return route({ request, env, params: { id: space, memberId: id, inviteId: id } } as Parameters<Route>[0]);
}

async function create(address: string, role = "member", who = "owner") {
  const response = await call(invite, { who, body: { email: address + "@example.org", role } });
  expect(response.status).toBe(201);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  const row = await response.json<{ id: string; inviteUrl: string; expiresAt: string; status: string }>();
  const url = new URL(row.inviteUrl);
  expect(url.origin).toBe("https://lab.example");
  expect(url.pathname).toBe("/workspaces/invites/" + row.id + "/accept");
  expect(url.search).toBe("");
  expect(row.status).toBe("invited");
  const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  return { who: address.toLowerCase(), id: row.id, body: { token } };
}

beforeEach(async () => {
  env = { LAB_DB: labDb(), JWT_SECRET: "test-only", LAB_WORKSPACE_SHARING: "enabled", APP_BASE_URL: "https://lab.example" };
  await env.LAB_DB!.exec(`INSERT INTO lab_workspaces(id,owner_id,name,created_at,updated_at)
    VALUES ('shared','owner','Group','2026-01-01','2026-01-01'), ('other','other','Independent','2026-01-01','2026-01-01')`);
});

describe("User System workspace members", () => {
  it("requires opt-in and a User System identity, and keeps the virtual owner visible", async () => {
    const body = { email: "member@example.org" };
    expect((await call(invite, { who: "", body })).status).toBe(401);
    delete env.LAB_WORKSPACE_SHARING;
    for (const route of [invite, edit, remove, invites, accept]) {
      const response = await call(route, { body: route === invites || route === remove ? undefined : body });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "sharing_disabled" });
    }
    const disabled = await call(members);
    expect(disabled.headers.get("X-Lab-Workspace-Sharing")).toBe("disabled");
    expect(await disabled.json()).toMatchObject([{ role: "owner", userId: "owner" }]);
    env.LAB_WORKSPACE_SHARING = "enabled";
    const local = await call(invite, { local: true, body });
    expect(await local.json()).toMatchObject({ code: "user_system_required" });
    const personal = await call(members, { space: "lab-workspace-owner" });
    expect(personal.headers.get("X-Lab-Workspace-Sharing")).toBe("personal");
    expect(await personal.json()).toMatchObject([{ role: "owner" }]);
    expect((await call(invite, { space: "lab-workspace-owner", body })).status).toBe(403);
    expect((await call(members, { space: "lab-workspace-other" })).status).toBe(404);
    expect((await call(members, { who: "stranger" })).status).toBe(404);
    expect((await call(invite, { body: { ...body, role: "owner" } })).status).toBe(400);
    expect((await call(invite, { body: { email: "owner@example.org" } })).status).toBe(409);
    expect((await call(remove, { id: "member-owner" })).status).toBe(403);
    expect((await call(edit, { id: "member-owner", body: { role: "viewer" } })).status).toBe(403);
  });

  it("stores a digest only, hides pending addresses and consumes the invite exactly once", async () => {
    const link = await create("Viewer", "viewer");
    const old = await env.LAB_DB!.prepare("SELECT * FROM lab_workspace_members WHERE id=?").bind(link.id).first();
    expect(JSON.stringify(old)).not.toContain(link.body.token);
    expect(old?.invite_token_hash).toMatch(/^[0-9a-f]{64}$/);
    for (const route of [members, invites]) {
      const response = await (await call(route)).text();
      expect(response).toContain("viewer@example.org");
      expect(response).not.toContain(link.body.token);
      expect(response).not.toContain(String(old?.invite_token_hash));
    }
    expect((await call(invite, { body: { email: "viewer@example.org" } })).status).toBe(409);
    expect((await call(accept, { ...link, local: true })).status).toBe(403);
    expect((await call(accept, { ...link, who: "wrong" })).status).toBe(403);
    expect((await call(accept, { ...link, mail: "" })).status).toBe(403);
    expect((await call(accept, { ...link, body: { token: "0".repeat(64) } })).status).toBe(404);
    expect((await call(accept, { ...link, body: {} })).status).toBe(400);
    const responses = await Promise.all([call(accept, link), call(accept, link)]);
    expect(responses.filter((response) => response.ok)).toHaveLength(1);
    const success = responses.find((response) => response.ok)!;
    expect(await success.json()).toMatchObject({
      workspace: { id: "shared", ownerUserId: "owner" }, member: { id: link.id, role: "viewer", status: "active", userId: "viewer" },
    });
    expect(await env.LAB_DB!.prepare("SELECT invite_token_hash FROM lab_workspace_members WHERE id=?").bind(link.id).first("invite_token_hash")).toBeNull();
    expect((await call(accept, link)).status).toBe(404);
    await create("second");
    const visible = await (await call(members, { who: "viewer" })).text();
    expect(visible).not.toContain("@example.org");
    expect(visible).not.toContain("invited\"");
    expect((await call(invites, { who: "viewer" })).status).toBe(403);
    expect((await call(invite, { who: "viewer", body: { email: "test@example.org" } })).status).toBe(403);
    expect((await call(edit, { who: "viewer", id: link.id, body: { role: "admin" } })).status).toBe(403);
    expect((await call(remove, { who: "viewer", id: link.id })).status).toBe(403);
    expect((await call(members, { who: "viewer", local: true })).status).toBe(404);
  });

  it("enforces manager boundaries, revokes pending and active access, and cancels former admins' links", async () => {
    const admin = await create("admin", "admin");
    expect((await call(accept, admin)).ok).toBe(true);
    expect((await call(invite, { who: "admin", body: { email: "new@example.org", role: "admin" } })).status).toBe(403);
    expect((await call(remove, { who: "admin", id: admin.id })).status).toBe(404);
    const member = await create("user", "member", "admin");
    expect((await call(accept, member)).ok).toBe(true);
    expect((await call(edit, { who: "admin", id: member.id, body: { role: "admin" } })).status).toBe(403);
    expect((await call(edit, { id: member.id, body: { role: "owner" } })).status).toBe(400);
    const updated = await call(edit, { who: "admin", id: member.id, body: { role: "viewer" } });
    expect(await updated.json()).toMatchObject({ role: "viewer", userId: "user" });
    expect((await call(remove, { who: "other", space: "other", id: member.id })).status).toBe(404);
    expect((await call(remove, { who: "admin", id: member.id })).ok).toBe(true);
    expect((await call(members, { who: "user" })).status).toBe(404);
    const pending = await create("pending", "viewer", "admin");
    expect((await call(edit, { id: admin.id, body: { role: "member" } })).ok).toBe(true);
    expect((await call(accept, pending)).status).toBe(404);
    expect((await call(invites, { who: "admin" })).status).toBe(403);
    const revoked = await create("revoked");
    expect((await call(remove, { id: revoked.id })).ok).toBe(true);
    expect((await call(accept, revoked)).status).toBe(404);
    expect((await call(edit, { id: admin.id, body: { role: "admin" } })).ok).toBe(true);
    const other = await create("other", "member", "admin");
    expect((await call(remove, { id: admin.id })).ok).toBe(true);
    expect((await call(accept, other)).status).toBe(404);
  });

  it("allows expired invitations to be replaced and cascades explicit workspace deletion", async () => {
    const expired = await create("late");
    await env.LAB_DB!.prepare("UPDATE lab_workspace_members SET expires_at='2020-01-01' WHERE id=?").bind(expired.id).run();
    expect((await call(accept, expired)).status).toBe(410);
    const current = await create("late");
    expect(current.id).not.toBe(expired.id);
    expect((await call(accept, expired)).status).toBe(404);
    expect((await call(accept, current)).ok).toBe(true);
    await create("waiting");
    await env.LAB_DB!.prepare("DELETE FROM lab_workspaces WHERE id='shared'").run();
    expect(await env.LAB_DB!.prepare("SELECT COUNT(*) n FROM lab_workspace_members").first("n")).toBe(0);
  });
});
it("shares only summaries in the accepted workspace, ends access on revocation", async () => {
  const db = env.LAB_DB!;
  await db.exec(`
    INSERT INTO lab_projects VALUES ('p','owner','shared','Shared project','now','now');
    INSERT INTO lab_analyses VALUES ('doc','owner','now','Sample','Other',1,'complete','source.xlsx',
      '{"experiment_summary":{"aim":"Visible aim","operator":"private label"}}','sensitive text','{}');
    INSERT INTO lab_project_analyses VALUES ('doc','owner','p');
  `);
  const invited = await create("partner","viewer");
  const asPartner = {who:"partner"};
  expect((await call(workspaceDetails,asPartner)).status).toBe(404);
  expect((await call(accept,invited)).ok).toBe(true);
  const preview = await (await call(workspaceDetails,asPartner)).text();
  expect(preview).toContain("Visible aim");
  expect(preview).not.toMatch(/private label|sensitive text|source.xlsx/);
  expect(await (await call(documents,asPartner)).json()).toEqual([]);
  expect((await call(remove,{id:invited.id})).ok).toBe(true);
  expect((await call(workspaceDetails,asPartner)).status).toBe(404);
});
