-- Materialized homepage provenance & accession rollups (pure additive; O(1) PK-range reads)
CREATE TABLE IF NOT EXISTS home_rollup (
  kind       TEXT NOT NULL,          -- 'agent' | 'source' | 'day' | 'meta'
  key        TEXT NOT NULL,          -- agent slug | source slug | 'YYYY-MM-DD' | 'last_accession' | 'unregistered'
  n          INTEGER NOT NULL DEFAULT 0,
  first_date TEXT,                   -- YYYY-MM-DD
  last_date  TEXT,                   -- YYYY-MM-DD; full ISO timestamp for meta/last_accession
  PRIMARY KEY (kind, key)
) WITHOUT ROWID;
