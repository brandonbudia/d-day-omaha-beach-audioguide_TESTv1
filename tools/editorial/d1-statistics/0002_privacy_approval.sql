CREATE TABLE IF NOT EXISTS statistics_privacy (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  controller TEXT NOT NULL,
  contact TEXT NOT NULL,
  notice_url TEXT NOT NULL,
  retention_days INTEGER NOT NULL CHECK (retention_days IN (30, 90, 365)),
  approved_at INTEGER NOT NULL,
  approved_by TEXT NOT NULL
);
