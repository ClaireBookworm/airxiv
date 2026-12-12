-- AI-RXIV Migration 0011: Pass-15..17 Scale, Leasing, Reclaim Backoff, Assembled Recovery & O(1) Listings (pure fast DDL)

-- 1. O(1) materialized subject counts synced automatically from category_day_counts (eliminates O(N) homepage/demo scans!)
CREATE TABLE IF NOT EXISTS category_published_counts (
  subject TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TRIGGER IF NOT EXISTS cdc_ai_pub_counts
AFTER INSERT ON category_day_counts
BEGIN
  INSERT INTO category_published_counts (subject, count)
  VALUES (new.subject, MAX(0, new.paper_count))
  ON CONFLICT(subject) DO UPDATE SET count = MAX(0, count + new.paper_count);
END;

CREATE TRIGGER IF NOT EXISTS cdc_au_pub_counts
AFTER UPDATE OF paper_count ON category_day_counts
BEGIN
  INSERT INTO category_published_counts (subject, count)
  VALUES (new.subject, MAX(0, new.paper_count - old.paper_count))
  ON CONFLICT(subject) DO UPDATE SET count = MAX(0, count + (new.paper_count - old.paper_count));
END;

CREATE TRIGGER IF NOT EXISTS cdc_ad_pub_counts
AFTER DELETE ON category_day_counts
BEGIN
  UPDATE category_published_counts
  SET count = MAX(0, count - old.paper_count)
  WHERE subject = old.subject;
END;

-- 2. Materialized 1-row-per-(subject, paper_id) index for archive & group listings (eliminates O(N) GROUP BY scans!)
CREATE TABLE IF NOT EXISTS paper_listings (
  subject TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  announced_date TEXT NOT NULL,
  list_rank INTEGER NOT NULL DEFAULT 0,
  is_primary INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subject, paper_id)
);

CREATE INDEX IF NOT EXISTS idx_pl_subj_date ON paper_listings(subject, announced_date DESC, paper_id DESC);
CREATE INDEX IF NOT EXISTS idx_pl_subj_rank ON paper_listings(subject, list_rank ASC, paper_id DESC);

CREATE TRIGGER IF NOT EXISTS pc_ai_listings
AFTER INSERT ON paper_categories
BEGIN
  INSERT INTO paper_listings (subject, paper_id, announced_date, list_rank, is_primary)
  VALUES (
    new.archive,
    new.paper_id,
    new.announced_date,
    CASE new.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END,
    new.is_primary
  )
  ON CONFLICT(subject, paper_id) DO UPDATE SET
    announced_date = MAX(paper_listings.announced_date, excluded.announced_date),
    list_rank = MIN(paper_listings.list_rank, excluded.list_rank),
    is_primary = MAX(paper_listings.is_primary, excluded.is_primary);

  INSERT INTO paper_listings (subject, paper_id, announced_date, list_rank, is_primary)
  VALUES (
    new.group_id,
    new.paper_id,
    new.announced_date,
    CASE new.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END,
    new.is_primary
  )
  ON CONFLICT(subject, paper_id) DO UPDATE SET
    announced_date = MAX(paper_listings.announced_date, excluded.announced_date),
    list_rank = MIN(paper_listings.list_rank, excluded.list_rank),
    is_primary = MAX(paper_listings.is_primary, excluded.is_primary);
END;

CREATE TRIGGER IF NOT EXISTS pc_ad_listings
AFTER DELETE ON paper_categories
BEGIN
  DELETE FROM paper_listings
  WHERE subject = old.archive AND paper_id = old.paper_id
    AND NOT EXISTS (SELECT 1 FROM paper_categories WHERE paper_id = old.paper_id AND archive = old.archive);

  DELETE FROM paper_listings
  WHERE subject = old.group_id AND paper_id = old.paper_id
    AND NOT EXISTS (SELECT 1 FROM paper_categories WHERE paper_id = old.paper_id AND group_id = old.group_id);
END;

-- 3. Index active uploads by (submission_id, status) & track assembled ETag & late-write reconciliation
CREATE INDEX IF NOT EXISTS idx_multipart_uploads_sub_status ON multipart_uploads(submission_id, status);
ALTER TABLE multipart_uploads ADD COLUMN assembled_etag TEXT;
ALTER TABLE multipart_uploads ADD COLUMN r2_reconciled INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_mu_aborted_reconcile ON multipart_uploads(status, r2_reconciled, updated_at) WHERE status = 'aborted' AND r2_reconciled = 0;

-- 4. Exclusive job leasing & retry backoff for ingest_jobs
ALTER TABLE ingest_jobs ADD COLUMN lease_token TEXT;
ALTER TABLE ingest_jobs ADD COLUMN next_attempt_at TEXT;
ALTER TABLE ingest_jobs ADD COLUMN updated_at TEXT;
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_queue ON ingest_jobs(status, job_type, next_attempt_at, created_at);

-- 5. Reclaim retry backoff counter & indexed due-reclaim admission check
ALTER TABLE r2_reclaims ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_r2_reclaims_user_ready ON r2_reclaims(user_id, ready_after_ms) WHERE user_id IS NOT NULL;
