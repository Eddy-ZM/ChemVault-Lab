-- Existing rows without a project link stay in their owner's personal project.
CREATE TABLE IF NOT EXISTS lab_workspaces (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_workspace_owner ON lab_workspaces(owner_id);
CREATE TABLE IF NOT EXISTS lab_projects (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(id, owner_id)
);
CREATE INDEX IF NOT EXISTS idx_lab_projects_owner ON lab_projects(owner_id, workspace_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lab_analysis_owner ON lab_analyses(id,owner_id);
CREATE TABLE IF NOT EXISTS lab_project_analyses (
  analysis_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL,
  FOREIGN KEY(analysis_id,owner_id) REFERENCES lab_analyses(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(project_id,owner_id) REFERENCES lab_projects(id,owner_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_lab_project_analyses ON lab_project_analyses(owner_id,project_id);
