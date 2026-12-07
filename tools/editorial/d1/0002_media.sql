CREATE TABLE IF NOT EXISTS editorial_media (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
  mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp', 'audio/mpeg')),
  bytes INTEGER NOT NULL CHECK (bytes > 0 AND bytes <= 31457280),
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1))
);
