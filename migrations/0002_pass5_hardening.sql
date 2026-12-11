-- AI-RXIV Migration 0002: Pass-5 Concurrency, Accounting, Indexing & Trigger Hardening

-- 1. Unique per-attempt claim tokens for upload finalization/recovery and batch overwrites
ALTER TABLE multipart_uploads ADD COLUMN claim_token TEXT;
ALTER TABLE multipart_uploads ADD COLUMN staging_reserved_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE multipart_parts ADD COLUMN attempt_token TEXT;
ALTER TABLE papers ADD COLUMN ingest_token TEXT;

-- 2. Indexes for submissions R2 reference checks, active upload caps, and Atom updated_at sorting
CREATE INDEX IF NOT EXISTS idx_submissions_pdf_r2_key ON submissions(pdf_r2_key) WHERE pdf_r2_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_submissions_src_r2_key ON submissions(src_r2_key) WHERE src_r2_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mu_user_active ON multipart_uploads(user_id, status) WHERE status IN ('in_progress', 'completing', 'aborting');
CREATE INDEX IF NOT EXISTS idx_papers_vis_updated_desc ON papers(updated_at DESC, id DESC) WHERE status IN ('published', 'withdrawn');
CREATE INDEX IF NOT EXISTS idx_papers_vis_updated_asc ON papers(updated_at ASC, id ASC) WHERE status IN ('published', 'withdrawn');

-- 3. Atomic trigger: whenever a paper transitions published -> rejected, decrement category_day_counts in the SAME SQLite statement!
CREATE TRIGGER IF NOT EXISTS papers_au_reject_counts
AFTER UPDATE OF status ON papers
WHEN old.status = 'published' AND new.status = 'rejected'
BEGIN
  UPDATE category_day_counts
  SET paper_count = MAX(0, paper_count - 1)
  WHERE (subject, announced_date) IN (
    SELECT category, announced_date FROM paper_categories WHERE paper_id = new.id
    UNION
    SELECT archive, announced_date FROM paper_categories WHERE paper_id = new.id
    UNION
    SELECT group_id, announced_date FROM paper_categories WHERE paper_id = new.id
  );
END;

-- 4. Atomic trigger: whenever an unpublished draft is deleted (e.g. expiry), enqueue its exact R2 keys in r2_reclaims from the deleted row!
CREATE TRIGGER IF NOT EXISTS submissions_ad_reclaim
AFTER DELETE ON submissions
WHEN old.status IN ('draft', 'files_uploaded')
BEGIN
  INSERT OR IGNORE INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms)
  SELECT old.pdf_r2_key, old.user_id, old.pdf_size_bytes, 0
  WHERE old.pdf_r2_key IS NOT NULL AND old.pdf_r2_key != '';

  INSERT OR IGNORE INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms)
  SELECT old.src_r2_key, old.user_id, old.src_size_bytes, 0
  WHERE old.src_r2_key IS NOT NULL AND old.src_r2_key != '';
END;
