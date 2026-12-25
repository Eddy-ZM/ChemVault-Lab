import { requireSession } from "../auth/jwt";
import type { ChemVaultLabBindings } from "./bindings";

// Hub deploys one Worker module. Wrangler would turn SQL imports into separate assets.
// Tests compare these additive statements with migrations 0007–0009.
export const extractSchema = [
  `CREATE TABLE IF NOT EXISTS lab_batch_items (
  id TEXT PRIMARY KEY,
  batch_job_id TEXT NOT NULL REFERENCES lab_batch_jobs(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  source_analysis_id TEXT,
  output_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_type TEXT,
  options_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (batch_job_id, position)
)`,
  `CREATE INDEX IF NOT EXISTS idx_lab_batch_items_owner ON lab_batch_items(owner_id, batch_job_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_lab_batch_items_source ON lab_batch_items(owner_id, source_analysis_id)`,
  `CREATE TABLE IF NOT EXISTS lab_batch_reservations (
  item_id TEXT PRIMARY KEY REFERENCES lab_batch_items(id) ON DELETE CASCADE,
  reservation_id TEXT NOT NULL UNIQUE REFERENCES lab_analysis_rate_limits(id) ON DELETE CASCADE
)`,
  `CREATE TABLE IF NOT EXISTS lab_workspaces (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_lab_workspace_owner ON lab_workspaces(owner_id)`,
  `CREATE TABLE IF NOT EXISTS lab_projects (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(id, owner_id)
)`,
  `CREATE INDEX IF NOT EXISTS idx_lab_projects_owner ON lab_projects(owner_id, workspace_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_lab_analysis_owner ON lab_analyses(id,owner_id)`,
  `CREATE TABLE IF NOT EXISTS lab_project_analyses (
  analysis_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
  FOREIGN KEY(analysis_id,owner_id) REFERENCES lab_analyses(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(project_id,owner_id) REFERENCES lab_projects(id,owner_id) ON DELETE RESTRICT
)`,
  `CREATE INDEX IF NOT EXISTS idx_lab_project_analyses ON lab_project_analyses(owner_id,project_id)`,
  `CREATE TABLE IF NOT EXISTS lab_workspace_members (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES lab_workspaces(id) ON DELETE CASCADE
    CHECK (workspace_id NOT LIKE 'lab-workspace-%'),
  user_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'member', 'admin')),
  status TEXT NOT NULL CHECK (status IN ('invited', 'active')),
  invited_email TEXT NOT NULL COLLATE NOCASE,
  invited_by_user_id TEXT NOT NULL,
  invite_token_hash TEXT,
  expires_at TEXT NOT NULL,
  joined_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, user_id),
  UNIQUE(workspace_id, invited_email),
  CHECK (
    (status='invited' AND user_id IS NULL AND joined_at IS NULL AND invite_token_hash IS NOT NULL)
    OR
    (status='active' AND user_id IS NOT NULL AND joined_at IS NOT NULL AND invite_token_hash IS NULL)
  )
)`,
  `CREATE INDEX IF NOT EXISTS idx_lab_members_user ON lab_workspace_members(user_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_lab_members_inviter ON lab_workspace_members(invited_by_user_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_lab_members_email ON lab_workspace_members(invited_email, status)`,
  `CREATE TRIGGER IF NOT EXISTS lab_remove_admin_invites
AFTER DELETE ON lab_workspace_members
WHEN OLD.role='admin' AND OLD.status='active'
BEGIN
  DELETE FROM lab_workspace_members
    WHERE workspace_id=OLD.workspace_id AND invited_by_user_id=OLD.user_id AND status='invited';
END`,
  `CREATE TRIGGER IF NOT EXISTS lab_demote_admin_invites
AFTER UPDATE OF role ON lab_workspace_members
WHEN OLD.role='admin' AND NEW.role<>'admin' AND OLD.status='active'
BEGIN
  DELETE FROM lab_workspace_members
    WHERE workspace_id=OLD.workspace_id AND invited_by_user_id=OLD.user_id AND status='invited';
END`,
];

const ready = new WeakSet<D1Database>();
export async function ensureExtractSchema(db:D1Database) {
  if (ready.has(db)) return;
  const names=extractSchema.map(sql=>sql.match(/^CREATE (?:UNIQUE )?(?:TABLE|TRIGGER|INDEX) IF NOT EXISTS (\w+)/)?.[1]);
  const existing=await db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(names)).first<{n:number}>();
  if (existing?.n !== names.length) {
    // No existing table is rewritten. A concurrent cold start can safely repeat all statements.
    const result=await db.batch(extractSchema.map(sql=>db.prepare(sql)));
    if (result.some(row=>!row.success)) throw new Error("Workspace schema unavailable");
  }
  ready.add(db);
}

// Run the bootstrap only in the approved deployment and only for a signed-in request.
// The extraction worker heartbeat, public assets and auth callbacks never trigger it.
export const workspaceStorage: PagesFunction<ChemVaultLabBindings> = async ({request,env,next})=>{
  const db=env.LAB_DB;
  if (db && !ready.has(db) && !/^\/api\/(auth|internal)(\/|$)/.test(new URL(request.url).pathname) &&
      await requireSession(request,env)) {
    try { await ensureExtractSchema(db); }
    catch { return Response.json({error:"Lab workspace storage is not ready."},{status:503,headers:{"Cache-Control":"no-store"}}); }
  }
  return next();
};
