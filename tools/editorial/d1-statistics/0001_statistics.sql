CREATE TABLE statistics_settings (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  retention_days INTEGER NOT NULL CHECK (retention_days IN (30, 90, 365)),
  history_floor TEXT NOT NULL DEFAULT '0000-01-01'
);

INSERT INTO statistics_settings (slot, enabled, epoch, retention_days) VALUES (1, 0, 1, 90);

CREATE TABLE statistics_budget (
  utc_day INTEGER PRIMARY KEY,
  received INTEGER NOT NULL DEFAULT 0,
  pruned INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE statistics_storage (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  receipts INTEGER NOT NULL DEFAULT 0,
  rollups INTEGER NOT NULL DEFAULT 0
);

INSERT INTO statistics_storage (slot) VALUES (1);

CREATE TABLE statistics_daily (
  day TEXT NOT NULL,
  station TEXT NOT NULL,
  language TEXT NOT NULL,
  network TEXT NOT NULL,
  sessions INTEGER NOT NULL,
  consultations INTEGER NOT NULL,
  starts INTEGER NOT NULL,
  completions INTEGER NOT NULL,
  cohort_completions INTEGER NOT NULL DEFAULT 0,
  listen_ms INTEGER NOT NULL,
  downloads INTEGER NOT NULL,
  late INTEGER NOT NULL,
  events INTEGER NOT NULL,
  PRIMARY KEY (day, station, language, network)
) WITHOUT ROWID;

CREATE TABLE statistics_receipt (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  received_day INTEGER NOT NULL,
  day TEXT NOT NULL,
  station TEXT NOT NULL,
  language TEXT NOT NULL,
  network TEXT NOT NULL,
  kind TEXT NOT NULL,
  milliseconds INTEGER NOT NULL,
  late INTEGER NOT NULL,
  started_day TEXT,
  started_network TEXT
) WITHOUT ROWID;

CREATE INDEX statistics_receipt_expiry ON statistics_receipt (expires_at);

CREATE TRIGGER statistics_count_rollup AFTER INSERT ON statistics_daily
BEGIN
  UPDATE statistics_storage SET rollups = rollups + 1 WHERE slot = 1;
END;

CREATE TRIGGER statistics_uncount_rollup AFTER DELETE ON statistics_daily
BEGIN
  UPDATE statistics_storage SET rollups = rollups - 1 WHERE slot = 1;
END;

CREATE TRIGGER statistics_uncount_receipt AFTER DELETE ON statistics_receipt
BEGIN
  UPDATE statistics_storage SET receipts = receipts - 1 WHERE slot = 1;
END;

CREATE TRIGGER statistics_aggregate_receipt AFTER INSERT ON statistics_receipt
BEGIN
  UPDATE statistics_storage SET receipts = receipts + 1 WHERE slot = 1;

  INSERT INTO statistics_budget (utc_day, received) VALUES (NEW.received_day, 1)
  ON CONFLICT (utc_day) DO UPDATE SET received = received + 1;

  INSERT INTO statistics_daily (
    day, station, language, network, sessions, consultations, starts, completions, listen_ms, downloads, late, events
  )
  VALUES (
    NEW.day, NEW.station, NEW.language, NEW.network, NEW.kind = 'session', NEW.kind = 'station', NEW.kind = 'play',
    NEW.kind = 'complete', NEW.milliseconds, NEW.kind = 'pack', NEW.late, 1
  )
  ON CONFLICT (day, station, language, network) DO UPDATE SET
    sessions = sessions + excluded.sessions,
    consultations = consultations + excluded.consultations,
    starts = starts + excluded.starts,
    completions = completions + excluded.completions,
    listen_ms = listen_ms + excluded.listen_ms,
    downloads = downloads + excluded.downloads,
    late = late + excluded.late,
    events = events + 1;

  INSERT INTO statistics_daily (
    day, station, language, network, sessions, consultations, starts, completions, cohort_completions, listen_ms, downloads, late, events
  )
  SELECT NEW.started_day, NEW.station, NEW.language, NEW.started_network, 0, 0, 0, 0, 1, 0, 0, 0, 0
  WHERE NEW.kind = 'complete' AND NEW.started_day IS NOT NULL AND NEW.started_network IS NOT NULL
  ON CONFLICT (day, station, language, network) DO UPDATE SET cohort_completions = cohort_completions + 1;
END;
