-- AI-RXIV Migration 0013: O(log N) OAI-PMH Set Index, Validation Lease Marker, Broker Ownership & Backfill Checkpoints (pure fast DDL)

-- 1. Atomic single-batch validation lease marker on paper_versions (brand-new column name: safe on ALL prior 0011 histories!)
ALTER TABLE paper_versions ADD COLUMN val_lease_token TEXT;

-- 2. Partial index for active user uploads (replaces 0002's narrower predicate to include `assembled`!) & O(unpinned) ETag gate
DROP INDEX IF EXISTS idx_mu_user_active;
CREATE INDEX IF NOT EXISTS idx_mu_user_active
  ON multipart_uploads(user_id, status)
  WHERE status IN ('in_progress', 'completing', 'aborting', 'assembled');

CREATE INDEX IF NOT EXISTS idx_pv_unpinned_valid
  ON paper_versions(paper_id, version)
  WHERE validation_status = 'valid'
    AND source_type != 'withdrawn'
    AND pdf_r2_key IS NOT NULL
    AND pdf_r2_key != ''
    AND TRIM(COALESCE(pdf_etag, '')) = '';

-- 3. Explicit broker-retry ownership on ingest_jobs so cron re-dispatches broker-owned jobs instead of bypassing DLQ
ALTER TABLE ingest_jobs ADD COLUMN broker_managed INTEGER NOT NULL DEFAULT 0;

-- 4. Durable checkpoint table for one-time metadata backfills (zero full-catalog re-sweeps on subsequent deploys!)
CREATE TABLE IF NOT EXISTS backfill_checkpoints (
  key TEXT PRIMARY KEY,
  cursor TEXT NOT NULL DEFAULT '',
  completed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 5. Materialized O(log N) OAI-PMH set index ordered by (set_spec, oai_datestamp, paper_id)
-- Eliminates full-catalog scans for BOTH dense AND sparse/empty OAI sets!
CREATE TABLE IF NOT EXISTS paper_set_index (
  set_spec TEXT NOT NULL,
  oai_datestamp TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  PRIMARY KEY (set_spec, oai_datestamp, paper_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_psi_paper ON paper_set_index(paper_id);

CREATE TRIGGER IF NOT EXISTS pc_ai_set_index
AFTER INSERT ON paper_categories
BEGIN
  INSERT OR IGNORE INTO paper_set_index (set_spec, oai_datestamp, paper_id)
  SELECT new.category,
         COALESCE(NULLIF(p.oai_datestamp, ''), new.announced_date),
         new.paper_id
  FROM papers p WHERE p.id = new.paper_id;

  INSERT OR IGNORE INTO paper_set_index (set_spec, oai_datestamp, paper_id)
  SELECT new.archive,
         COALESCE(NULLIF(p.oai_datestamp, ''), new.announced_date),
         new.paper_id
  FROM papers p WHERE p.id = new.paper_id;
END;

CREATE TRIGGER IF NOT EXISTS pc_ad_set_index
AFTER DELETE ON paper_categories
BEGIN
  DELETE FROM paper_set_index
  WHERE paper_id = old.paper_id AND set_spec = old.category;

  DELETE FROM paper_set_index
  WHERE paper_id = old.paper_id AND set_spec = old.archive
    AND NOT EXISTS (
      SELECT 1 FROM paper_categories
      WHERE paper_id = old.paper_id AND archive = old.archive
    );
END;

CREATE TRIGGER IF NOT EXISTS papers_au_oai_set_index
AFTER UPDATE OF oai_datestamp ON papers
WHEN OLD.oai_datestamp != NEW.oai_datestamp
BEGIN
  UPDATE paper_set_index
  SET oai_datestamp = NEW.oai_datestamp
  WHERE paper_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS papers_ad_set_index
AFTER DELETE ON papers
BEGIN
  DELETE FROM paper_set_index WHERE paper_id = OLD.id;
END;

-- 6. Upgrade paper_listings insert trigger so primary-category rank ALWAYS wins over same-archive cross-list rank!
DROP TRIGGER IF EXISTS pc_ai_listings;
CREATE TRIGGER pc_ai_listings
AFTER INSERT ON paper_categories
BEGIN
  INSERT INTO paper_listings (subject, paper_id, yymm, announced_date, list_rank, is_primary)
  VALUES (
    new.archive,
    new.paper_id,
    new.yymm,
    new.announced_date,
    CASE new.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END,
    new.is_primary
  )
  ON CONFLICT(subject, paper_id) DO UPDATE SET
    yymm = MAX(paper_listings.yymm, excluded.yymm),
    announced_date = MAX(paper_listings.announced_date, excluded.announced_date),
    list_rank = CASE
      WHEN excluded.is_primary = 1 THEN excluded.list_rank
      WHEN paper_listings.is_primary = 1 THEN paper_listings.list_rank
      ELSE MIN(paper_listings.list_rank, excluded.list_rank)
    END,
    is_primary = MAX(paper_listings.is_primary, excluded.is_primary);

  INSERT INTO paper_listings (subject, paper_id, yymm, announced_date, list_rank, is_primary)
  VALUES (
    new.group_id,
    new.paper_id,
    new.yymm,
    new.announced_date,
    CASE new.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END,
    new.is_primary
  )
  ON CONFLICT(subject, paper_id) DO UPDATE SET
    yymm = MAX(paper_listings.yymm, excluded.yymm),
    announced_date = MAX(paper_listings.announced_date, excluded.announced_date),
    list_rank = CASE
      WHEN excluded.is_primary = 1 THEN excluded.list_rank
      WHEN paper_listings.is_primary = 1 THEN paper_listings.list_rank
      ELSE MIN(paper_listings.list_rank, excluded.list_rank)
    END,
    is_primary = MAX(paper_listings.is_primary, excluded.is_primary);
END;
