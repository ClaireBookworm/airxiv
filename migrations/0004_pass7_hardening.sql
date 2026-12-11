-- AI-RXIV Migration 0004: Pass-7 Hardening (version license snapshots & upload base slot pinning)

ALTER TABLE paper_versions ADD COLUMN license_uri TEXT;
ALTER TABLE multipart_uploads ADD COLUMN base_draft_rev INTEGER;
ALTER TABLE multipart_uploads ADD COLUMN base_r2_key TEXT;
