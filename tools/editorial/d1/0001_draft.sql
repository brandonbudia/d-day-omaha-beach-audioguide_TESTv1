CREATE TABLE IF NOT EXISTS editorial_draft (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  revision TEXT NOT NULL CHECK (length(revision) = 64),
  draft TEXT NOT NULL CHECK (length(CAST(draft AS BLOB)) <= 1048576 AND json_valid(draft))
);
