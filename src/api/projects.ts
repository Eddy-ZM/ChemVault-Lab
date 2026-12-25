import type { ChemVaultLabBindings } from "../db/bindings";
import { requireSession } from "../auth/jwt";
import { toProject, toWorkspace } from "./extractCompat";
import { projectInventory } from "../storage/projects";

type Collection = "projects" | "workspaces";
const fail = (error: string, status = 400) => Response.json({ error }, { status });

export function collectionRoute(kind: Collection): PagesFunction<ChemVaultLabBindings> {
  return async ({ env, request, params }) => {
    const session = await requireSession(request, env);
    if (!session) return fail("Sign in to ChemVault Lab.", 401);
    const db = env.LAB_DB;
    if (!db) return fail("Workspace storage unavailable.", 503);
    const owner = session.sub;
    const id = String(params.id || "");
    const data = await projectInventory(db, owner);
    const defaultSpace = toWorkspace(session);
    const defaultProject = toProject(session);
    const spaces = [defaultSpace, ...data.workspaces].map((space) => ({ ...space, role: "owner" }));
    const projects = [defaultProject, ...data.projects];
    const missing = () => fail("Workspace or project not found.", 404);
    const space = spaces.find((item) => item.id === id);
    const now = new Date().toISOString();
    const members = (workspaceId: string) => [
      {
        id: "member-" + owner,
        workspaceId,
        userId: owner,
        role: "owner",
        status: "active",
        invitedEmail: session.email ?? null,
      },
    ];

    if (request.method === "GET") {
      if (kind === "projects") {
        const workspace = new URL(request.url).searchParams.get("workspaceId");
        const project = projects.find((item) => item.id === id);
        if (id) return project ? Response.json(project) : missing();
        return Response.json(projects.filter((item) => !workspace || item.workspaceId === workspace));
      }
      if (env.LAB_WORKSPACE_SHARING === "enabled" && session.provider === "user-system") {
        if (!id) {
          const shared = await db
            .prepare(
              `SELECT w.id,w.name,m.role FROM lab_workspace_members m
             JOIN lab_workspaces w ON w.id=m.workspace_id WHERE m.user_id=? AND m.status='active'`,
            )
            .bind(owner)
            .all();
          return Response.json([...spaces, ...shared.results], { headers: { "Cache-Control": "private, no-store" } });
        }
        if (!space) {
          // Only return the brief preview selected here. Do not expose file keys,
          // source files, personal projects, user profiles or access to owner routes.
          const preview = await db
            .prepare(
              `SELECT w.name AS workspaceName,m.role,p.id,p.name,
                    a.experiment_title AS title,a.experiment_type AS type,
                    json_extract(a.analysis_json,'$.experiment_summary.aim') AS aim,a.created_at AS createdAt
             FROM lab_workspace_members m JOIN lab_workspaces w ON w.id=m.workspace_id
             LEFT JOIN lab_projects p ON p.workspace_id=w.id AND p.owner_id=w.owner_id
             LEFT JOIN lab_project_analyses pa ON pa.project_id=p.id AND pa.owner_id=w.owner_id
             LEFT JOIN lab_analyses a ON a.id=pa.analysis_id AND a.owner_id=w.owner_id
             WHERE m.workspace_id=? AND m.user_id=? AND m.status='active' ORDER BY p.created_at,a.created_at DESC`,
            )
            .bind(id, owner)
            .all();
          if (!preview.results.length) return missing();
          const { workspaceName: name, role } = preview.results[0];
          return Response.json(
            { id, name, role, preview: preview.results.filter((row) => row.id) },
            { headers: { "Cache-Control": "private, no-store" } },
          );
        }
      }
      if (!id) return Response.json(spaces);
      if (!space) return missing();
      return Response.json({
        ...space,
        members: members(id),
        projects: projects.filter((item) => item.workspaceId === id),
      });
    }
    if (id && (!space || id === defaultSpace.id)) return missing();
    if (request.method === "DELETE") {
      const result = await db
        .prepare(
          `DELETE FROM lab_workspaces WHERE id=? AND owner_id=? AND NOT EXISTS
          (SELECT 1 FROM lab_projects WHERE workspace_id=? AND owner_id=?)`,
        )
        .bind(id, owner, id, owner)
        .run();
      return result.meta.changes
        ? Response.json({ deleted: true })
        : fail("Move projects before deleting this workspace.", 409);
    }
    const body = await request.json<{ name?: string; workspaceId?: string; workspace_id?: string }>().catch(() => null);
    const name = typeof body?.name === "string" && body.name.trim();
    if (!name || name.length > 160) return fail("Choose a name between 1 and 160 characters.");
    if (kind === "projects") {
      const workspaceId = body?.workspaceId || body?.workspace_id || defaultSpace.id;
      if (!spaces.some((item) => item.id === workspaceId)) return missing();
      const project = { id: crypto.randomUUID(), workspaceId, userId: owner, name, createdAt: now, updatedAt: now };
      const created = await db
        .prepare(
          `INSERT INTO lab_projects (id,owner_id,workspace_id,name,created_at,updated_at)
         SELECT ?,?,?,?,?,? WHERE ?=? OR EXISTS(SELECT 1 FROM lab_workspaces WHERE id=? AND owner_id=?)`,
        )
        .bind(project.id, owner, workspaceId, name, now, now, workspaceId, defaultSpace.id, workspaceId, owner)
        .run();
      return created.meta.changes ? Response.json(project, { status: 201 }) : missing();
    }
    if (id && request.method === "PATCH") {
      await db
        .prepare("UPDATE lab_workspaces SET name=?,updated_at=? WHERE id=? AND owner_id=?")
        .bind(name, now, id, owner)
        .run();
      return Response.json({ ...space, name, updatedAt: now });
    }
    const created = { ...defaultSpace, id: crypto.randomUUID(), name, createdAt: now, updatedAt: now };
    await db
      .prepare("INSERT INTO lab_workspaces(id,owner_id,name,created_at,updated_at) VALUES (?,?,?,?,?)")
      .bind(created.id, owner, name, now, now)
      .run();
    return Response.json({ ...created, members: members(created.id), projects: [] }, { status: 201 });
  };
}
