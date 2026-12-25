-- Only explicitly created workspaces can have members. Personal workspaces
-- are virtual and have neither a row nor a shareable identifier here.
CREATE TABLE IF NOT EXISTS lab_workspace_members (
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
);
CREATE INDEX IF NOT EXISTS idx_lab_members_user ON lab_workspace_members(user_id, status);
CREATE INDEX IF NOT EXISTS idx_lab_members_inviter ON lab_workspace_members(invited_by_user_id, status);
CREATE INDEX IF NOT EXISTS idx_lab_members_email ON lab_workspace_members(invited_email, status);

-- A former administrator's outstanding links must not confer access later.
CREATE TRIGGER IF NOT EXISTS lab_remove_admin_invites
AFTER DELETE ON lab_workspace_members
WHEN OLD.role='admin' AND OLD.status='active'
BEGIN
  DELETE FROM lab_workspace_members
    WHERE workspace_id=OLD.workspace_id AND invited_by_user_id=OLD.user_id AND status='invited';
END;
CREATE TRIGGER IF NOT EXISTS lab_demote_admin_invites
AFTER UPDATE OF role ON lab_workspace_members
WHEN OLD.role='admin' AND NEW.role<>'admin' AND OLD.status='active'
BEGIN
  DELETE FROM lab_workspace_members
    WHERE workspace_id=OLD.workspace_id AND invited_by_user_id=OLD.user_id AND status='invited';
END;
