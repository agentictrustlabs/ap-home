-- One database per Home. Keys are opaque and values are the broker's original bytes.
CREATE TABLE IF NOT EXISTS broker (
  k TEXT PRIMARY KEY, v TEXT NOT NULL, expires INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS broker_expiry ON broker (expires) WHERE expires IS NOT NULL;
