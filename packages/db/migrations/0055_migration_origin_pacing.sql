-- Shared by every migration fetching the same external origin, across spaces and workers.
CREATE TABLE migration_origin_pacing (
  origin TEXT PRIMARY KEY NOT NULL,
  next_at INTEGER NOT NULL,
  delay_ms INTEGER NOT NULL,
  lease_id TEXT
);
