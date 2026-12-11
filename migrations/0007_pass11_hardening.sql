-- AI-RXIV Migration 0007: Pass-11 Version ETag Pinning, Per-Version Page Counts & User Reclaim Index (schema-only)

ALTER TABLE paper_versions ADD COLUMN pdf_etag TEXT;
ALTER TABLE paper_versions ADD COLUMN pdf_pages INTEGER;

CREATE INDEX IF NOT EXISTS idx_r2_reclaims_user ON r2_reclaims(user_id) WHERE user_id IS NOT NULL;
