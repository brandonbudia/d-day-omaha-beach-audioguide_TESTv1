CREATE TABLE IF NOT EXISTS editorial_build_upload (
  build_id TEXT PRIMARY KEY REFERENCES editorial_build(id),
  run_attempt INTEGER NOT NULL,
  upload_token TEXT,
  completion_token TEXT,
  audio_lengths TEXT NOT NULL CHECK (json_valid(audio_lengths))
);
