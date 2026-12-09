CREATE TABLE IF NOT EXISTS editorial_build (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  slot INTEGER NOT NULL DEFAULT 1 CHECK (slot = 1),
  revision TEXT NOT NULL CHECK (length(revision) = 64),
  draft TEXT NOT NULL CHECK (length(CAST(draft AS BLOB)) <= 1048576 AND json_valid(draft)),
  code_sha TEXT NOT NULL CHECK (length(code_sha) = 40),
  status TEXT NOT NULL CHECK (status IN ('queued', 'dispatching', 'running', 'ready', 'failed')),
  run_id INTEGER,
  run_attempt INTEGER,
  public_version TEXT CHECK (public_version IS NULL OR length(public_version) = 36),
  baseline_version TEXT CHECK (baseline_version IS NULL OR length(baseline_version) = 36),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS editorial_build_one_in_progress
  ON editorial_build(slot) WHERE status IN ('queued', 'dispatching', 'running');

CREATE INDEX IF NOT EXISTS editorial_build_recent ON editorial_build(created_at DESC);
