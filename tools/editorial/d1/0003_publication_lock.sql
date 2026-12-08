CREATE TABLE IF NOT EXISTS editorial_publication_lock (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
