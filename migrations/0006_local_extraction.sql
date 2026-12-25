CREATE TABLE IF NOT EXISTS lab_local_extraction (
  id TEXT PRIMARY KEY,
  owner TEXT UNIQUE NOT NULL,
  stamp INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  state TEXT NOT NULL,
  answer TEXT
);
