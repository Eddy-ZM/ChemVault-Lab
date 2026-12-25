-- Keep legacy aggregate-only batches readable. New work is claimed per item.
CREATE TABLE IF NOT EXISTS lab_batch_items (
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
);

CREATE INDEX IF NOT EXISTS idx_lab_batch_items_owner ON lab_batch_items(owner_id, batch_job_id, status);
CREATE INDEX IF NOT EXISTS idx_lab_batch_items_source ON lab_batch_items(owner_id, source_analysis_id);

-- Internal, transient links allow cancellation and crash recovery to refund
-- precisely one London-day reservation without exposing it in batch exports.
CREATE TABLE IF NOT EXISTS lab_batch_reservations (
  item_id TEXT PRIMARY KEY REFERENCES lab_batch_items(id) ON DELETE CASCADE,
  reservation_id TEXT NOT NULL UNIQUE REFERENCES lab_analysis_rate_limits(id) ON DELETE CASCADE
);
