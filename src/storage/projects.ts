import type { ChemVaultLabBindings as Env } from "../db/bindings";

export function personalProject(owner: string) {
  return "lab-project-" + owner.replace(/[^a-zA-Z0-9_-]+/g, "-");
}

export function personalWorkspace(owner: string) {
  return "lab-workspace-" + owner.replace(/[^a-zA-Z0-9_-]+/g, "-");
}

export async function canUseProject(env: Env, owner: string, id: string) {
  if (!owner || !env.LAB_DB) return false;
  return (
    id === personalProject(owner) ||
    !!(await env.LAB_DB.prepare("SELECT 1 FROM lab_projects WHERE id=? AND owner_id=?").bind(id, owner).first())
  );
}

export async function projectForAnalysis(env: Env, owner: string, id: string) {
  const row = await env.LAB_DB?.prepare(
    "SELECT project_id FROM lab_project_analyses WHERE owner_id=? AND analysis_id=?",
  )
    .bind(owner, id)
    .first<{ project_id: string }>();
  return row?.project_id ?? personalProject(owner);
}

export function projectStatement(db: D1Database, owner: string, analysis: string, project: string) {
  return db
    .prepare(
      `INSERT INTO lab_project_analyses(analysis_id,owner_id,project_id) VALUES (?,?,?)
    ON CONFLICT(analysis_id) DO UPDATE SET project_id=excluded.project_id
    WHERE lab_project_analyses.owner_id=excluded.owner_id`,
    )
    .bind(analysis, owner, project);
}

export async function assignProject(env: Env, owner: string, analysis: string, project: string) {
  const db = env.LAB_DB;
  if (!db || !(await canUseProject(env, owner, project))) return false;
  if (!(await db.prepare("SELECT 1 FROM lab_analyses WHERE id=? AND owner_id=?").bind(analysis, owner).first()))
    return false;
  if (project === personalProject(owner)) {
    await db.prepare("DELETE FROM lab_project_analyses WHERE analysis_id=? AND owner_id=?").bind(analysis, owner).run();
    return true;
  }
  return (await projectStatement(db, owner, analysis, project).run()).meta.changes === 1;
}

export async function projectInventory(db: D1Database, owner: string) {
  const [spaces, projects, assignments] = await db.batch([
    db
      .prepare(
        "SELECT id, name, owner_id AS ownerUserId, created_at AS createdAt, updated_at AS updatedAt FROM lab_workspaces WHERE owner_id=? ORDER BY created_at",
      )
      .bind(owner),
    db
      .prepare(
        "SELECT id, name, workspace_id AS workspaceId, owner_id AS userId, created_at AS createdAt, updated_at AS updatedAt FROM lab_projects WHERE owner_id=? ORDER BY created_at",
      )
      .bind(owner),
    db
      .prepare("SELECT analysis_id AS analysisId, project_id AS projectId FROM lab_project_analyses WHERE owner_id=?")
      .bind(owner),
  ]);
  return {
    workspaces: spaces.results as Array<{
      id: string;
      name: string;
      ownerUserId: string;
      createdAt: string;
      updatedAt: string;
    }>,
    projects: projects.results as Array<{
      id: string;
      name: string;
      userId: string;
      workspaceId: string;
      createdAt: string;
      updatedAt: string;
    }>,
    assignments: assignments.results as Array<{ analysisId: string; projectId: string }>,
  };
}

export async function deleteProjects(db: D1Database, owner: string) {
  await db.batch([
    db
      .prepare("DELETE FROM lab_workspace_members WHERE user_id=? OR (invited_by_user_id=? AND status='invited')")
      .bind(owner, owner),
    db.prepare("DELETE FROM lab_project_analyses WHERE owner_id=?").bind(owner),
    db.prepare("DELETE FROM lab_projects WHERE owner_id=?").bind(owner),
    db.prepare("DELETE FROM lab_workspaces WHERE owner_id=?").bind(owner),
  ]);
}
