ALTER TABLE editorial_draft ADD COLUMN saved_at INTEGER;
ALTER TABLE editorial_draft ADD COLUMN saved_by TEXT;

CREATE TABLE editorial_draft_history (
  revision TEXT PRIMARY KEY CHECK (length(revision) = 64),
  previous_revision TEXT CHECK (previous_revision IS NULL OR length(previous_revision) = 64),
  saved_at INTEGER NOT NULL,
  saved_by TEXT NOT NULL,
  draft TEXT NOT NULL CHECK (length(CAST(draft AS BLOB)) <= 1048576 AND json_valid(draft))
);

CREATE TRIGGER editorial_draft_history_insert AFTER INSERT ON editorial_draft
WHEN NEW.saved_at IS NOT NULL AND NEW.saved_by IS NOT NULL
BEGIN
  INSERT INTO editorial_draft_history (revision, previous_revision, saved_at, saved_by, draft)
    VALUES (NEW.revision, NULL, NEW.saved_at, NEW.saved_by, NEW.draft);
END;

CREATE TRIGGER editorial_draft_history_update AFTER UPDATE ON editorial_draft
WHEN NEW.revision <> OLD.revision AND NEW.saved_at IS NOT NULL AND NEW.saved_by IS NOT NULL
BEGIN
  INSERT INTO editorial_draft_history (revision, previous_revision, saved_at, saved_by, draft)
    VALUES (NEW.revision, OLD.revision, NEW.saved_at, NEW.saved_by, NEW.draft);
  DELETE FROM editorial_draft_history WHERE rowid IN (
    SELECT rowid FROM editorial_draft_history ORDER BY rowid DESC LIMIT -1 OFFSET 20
  );
END;
