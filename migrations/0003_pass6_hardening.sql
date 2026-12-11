-- AI-RXIV Migration 0003: Pass-6 Hardening (target_base_version & atomic part attempt token)

ALTER TABLE submissions ADD COLUMN target_base_version INTEGER;
ALTER TABLE multipart_uploads ADD COLUMN last_part_token TEXT;
