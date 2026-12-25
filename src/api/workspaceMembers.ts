import { z } from "zod";
import { requireSession, type LabSession } from "../auth/jwt";
import type { ChemVaultLabBindings } from "../db/bindings";
import { personalWorkspace } from "../storage/projects";

const role = z.enum(["viewer", "member", "admin"]);
const email = z.string().trim().toLowerCase().max(254).email();
const invitation = z.object({ email, role: role.default("member") }).strict();
const change = z.object({ role }).strict();
const acceptance = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Route = "members" | "invites" | "member" | "accept";
type Sharing = "enabled" | "disabled" | "personal" | "user-system-required";
type Workspace = { id: string; name: string; ownerUserId: string; createdAt: string; updatedAt: string };
type Actor = Workspace & { role: "owner" | z.infer<typeof role> };

const publicColumns = `id, workspace_id AS workspaceId, user_id AS userId, role, status,
  invited_email AS invitedEmail, invited_by_user_id AS invitedByUserId,
  expires_at AS expiresAt, joined_at AS joinedAt, created_at AS createdAt, updated_at AS updatedAt`;
const workspaceColumns = "w.id, w.name, w.owner_id AS ownerUserId, w.created_at AS createdAt, w.updated_at AS updatedAt";

function respond(value: unknown, status = 200, sharing: Sharing = "enabled") {
  return Response.json(value, {
    status, headers: { "Cache-Control": "private, no-store", "X-Lab-Workspace-Sharing": sharing },
  });
}

function fail(error: string, status = 400, code = "invalid_request", sharing: Sharing = "enabled") {
  return respond({ error, code }, status, sharing);
}

function unavailable(sharing: Exclude<Sharing, "enabled">) {
  const reasons = {
    disabled: ["Workspace sharing is disabled.", "sharing_disabled"],
    personal: ["Personal workspaces cannot be shared.", "personal_workspace"],
    "user-system-required": ["Sign in with ChemVault User System to share workspaces.", "user_system_required"],
  };
  return fail(reasons[sharing][0], 403, reasons[sharing][1], sharing);
}

function ownerMember(id: string, owner: string, session: LabSession) {
  return {
    id: "member-" + owner, workspaceId: id, userId: owner, role: "owner", status: "active",
    invitedEmail: session.sub === owner ? session.email ?? null : null,
  };
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(token: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

// Recheck current management rights inside every write, so removing an admin
// also blocks an in-flight mutation that passed the earlier membership check.
const managerSpace = `SELECT w.id FROM lab_workspaces w WHERE w.id=? AND w.id NOT LIKE 'lab-workspace-%'
  AND (w.owner_id=? OR EXISTS (
    SELECT 1 FROM lab_workspace_members m WHERE m.workspace_id=w.id AND m.user_id=?
    AND m.status='active' AND m.role='admin'
  ))`;

async function invite(db: D1Database, actor: Actor, session: LabSession, request: Request, base?: string) {
  const payload = invitation.safeParse(await request.json().catch(() => null));
  if (!payload.success) return fail("Supply a valid email and workspace role.");
  const { email: address, role: requested } = payload.data;
  if (requested === "admin" && actor.role !== "owner") return fail("Only the owner can appoint admins.", 403);
  if (address === session.email?.trim().toLowerCase()) return fail("You already belong to this workspace.", 409);
  const id = crypto.randomUUID();
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const url = new URL("/workspaces/invites/" + id + "/accept", base || "https://lab.chemvault.science");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    return fail("A secure workspace URL is required.", 503);
  }
  // A fragment stays out of HTTP request paths, server logs and Referer headers.
  url.hash = "token=" + token;
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 7 * 86400_000).toISOString();
  const row = await db.prepare(
    `INSERT INTO lab_workspace_members
       (id,workspace_id,role,status,invited_email,invited_by_user_id,invite_token_hash,expires_at,created_at,updated_at)
     SELECT ?,?,?,'invited',?,?,?,?,?,? WHERE EXISTS (${managerSpace})
     ON CONFLICT(workspace_id,invited_email) DO UPDATE SET
       id=excluded.id,role=excluded.role,invited_by_user_id=excluded.invited_by_user_id,
       invite_token_hash=excluded.invite_token_hash,expires_at=excluded.expires_at,
       created_at=excluded.created_at,updated_at=excluded.updated_at
     WHERE lab_workspace_members.status='invited' AND lab_workspace_members.expires_at<=excluded.created_at
       AND (lab_workspace_members.role!='admin' OR ?='owner')
     RETURNING ${publicColumns}`,
  ).bind(id, actor.id, requested, address, session.sub, await digest(token), expires, now, now,
    actor.id, session.sub, session.sub, actor.role).first();
  if (!row) return fail("Invitation unavailable. Check existing members and pending invitations.", 409);
  return respond({ ...row, inviteUrl: url.href }, 201);
}

async function accept(db: D1Database, session: LabSession, inviteId: string, request: Request) {
  const address = email.safeParse(session.email);
  if (!address.success) return fail("A User System account with an email is required.", 403);
  const payload = acceptance.safeParse(await request.json().catch(() => null));
  if (!payload.success) return fail("A valid invitation token is required.");
  const hash = await digest(payload.data.token);
  const found = await db.prepare(
    `SELECT ${workspaceColumns}, m.expires_at AS expires, m.invited_email AS invitedEmail
     FROM lab_workspace_members m JOIN lab_workspaces w ON w.id=m.workspace_id
     WHERE m.id=? AND m.status='invited' AND m.invite_token_hash=? AND w.id NOT LIKE 'lab-workspace-%'`,
  ).bind(inviteId, hash).first<Workspace & { expires: string; invitedEmail: string }>();
  if (!found) return fail("Invitation not found or already used.", 404);
  const { expires, invitedEmail, ...workspace } = found;
  const now = new Date().toISOString();
  if (expires <= now) return fail("Invitation expired.", 410, "invite_expired");
  if (invitedEmail !== address.data) return fail("Sign in with the invited User System email.", 403, "email_mismatch");
  if (workspace.ownerUserId === session.sub) return fail("You already own this workspace.", 409);
  // Consuming the digest, assigning the user and activating membership are atomic.
  const member = await db.prepare(
    `UPDATE lab_workspace_members SET user_id=?,status='active',invite_token_hash=NULL,joined_at=?,updated_at=?
     WHERE id=? AND workspace_id=? AND invited_email=? AND invite_token_hash=? AND status='invited' AND expires_at>?
       AND NOT EXISTS (SELECT 1 FROM lab_workspace_members WHERE workspace_id=? AND user_id=?)
     RETURNING ${publicColumns}`,
  ).bind(session.sub, now, now, inviteId, workspace.id, address.data, hash, now, workspace.id, session.sub).first();
  return member ? respond({ workspace, member }) : fail("Invitation already used or no longer available.", 409);
}

async function editMember(db: D1Database, actor: Actor, session: LabSession, memberId: string, request: Request) {
  // The owner has no membership row. Admins may only manage members and viewers.
  if (memberId === "member-" + actor.ownerUserId) return fail("Workspace ownership cannot be changed here.", 403);
  const scope = `WHERE id=? AND workspace_id IN (${managerSpace}) AND (role!='admin' OR ?='owner')`;
  const args = [memberId, actor.id, session.sub, session.sub, actor.role];
  if (request.method === "DELETE") {
    const row = await db.prepare(`DELETE FROM lab_workspace_members ${scope} RETURNING id`).bind(...args).first();
    return row ? respond({ deleted: true }) : fail("No manageable membership found.", 404);
  }
  const payload = change.safeParse(await request.json().catch(() => null));
  if (!payload.success) return fail("Choose viewer, member or admin.");
  if (payload.data.role === "admin" && actor.role !== "owner") return fail("Only the owner can appoint admins.", 403);
  const row = await db.prepare(
    `UPDATE lab_workspace_members SET role=?, updated_at=? ${scope} RETURNING ${publicColumns}`,
  ).bind(payload.data.role, new Date().toISOString(), ...args).first();
  return row ? respond(row) : fail("No manageable membership found.", 404);
}

export function workspaceMemberRoute(kind: Route): PagesFunction<ChemVaultLabBindings> {
  return async ({ request, env, params }) => {
    const session = await requireSession(request, env);
    if (!session?.sub) return fail("Sign in to ChemVault Lab.", 401);
    const id = String(params.id || "");
    const personal = kind !== "accept" && id.startsWith("lab-workspace-");
    const sharing: Sharing = personal ? "personal" : env.LAB_WORKSPACE_SHARING !== "enabled" ? "disabled"
      : session.provider !== "user-system" ? "user-system-required" : "enabled";
    const db = env.LAB_DB;
    if (sharing !== "enabled") {
      if (kind === "members") {
        const own = personal ? id === personalWorkspace(session.sub) : !!await db?.prepare(
          "SELECT 1 FROM lab_workspaces WHERE id=? AND owner_id=?",
        ).bind(id, session.sub).first();
        if (!own) return fail("Workspace not found.", 404, "not_found", sharing);
        return respond([ownerMember(id, session.sub, session)], 200, sharing);
      }
      return unavailable(sharing);
    }
    if (!db) return fail("Workspace storage unavailable.", 503);
    if (kind === "accept") return accept(db, session, String(params.inviteId || ""), request);
    const actor = await db.prepare(
      `SELECT ${workspaceColumns}, CASE WHEN w.owner_id=? THEN 'owner' ELSE m.role END AS role
       FROM lab_workspaces w LEFT JOIN lab_workspace_members m ON m.workspace_id=w.id AND m.user_id=? AND m.status='active'
       WHERE w.id=? AND w.id NOT LIKE 'lab-workspace-%' AND (w.owner_id=? OR m.id IS NOT NULL)`,
    ).bind(session.sub, session.sub, id, session.sub).first<Actor>();
    if (!actor) return fail("Workspace not found.", 404);
    const manages = actor.role === "owner" || actor.role === "admin";
    if (kind === "members" || (kind === "invites" && request.method === "GET")) {
      if (kind === "invites" && !manages) return fail("Workspace administration required.", 403);
      const filter = kind === "invites" ? "AND status='invited'" : manages ? "" : "AND status='active'";
      const columns = manages ? publicColumns :
        "id,workspace_id AS workspaceId,user_id AS userId,role,status,joined_at AS joinedAt";
      const { results } = await db.prepare(
        `SELECT ${columns} FROM lab_workspace_members WHERE workspace_id=? ${filter} ORDER BY created_at,id`,
      ).bind(id).all();
      return kind === "invites" ? respond(results) : respond([ownerMember(id, actor.ownerUserId, session), ...results]);
    }
    if (!manages) return fail("Workspace administration required.", 403);
    return kind === "invites" ? invite(db, actor, session, request, env.APP_BASE_URL) :
      editMember(db, actor, session, String(params.memberId || ""), request);
  };
}
