-- AI-RXIV Migration 0006: Pass-10 Category Snapshots & Atomic Multipart Part Previous-State Capture (schema-only)

ALTER TABLE paper_versions ADD COLUMN primary_category TEXT;
ALTER TABLE paper_versions ADD COLUMN categories_json TEXT;

ALTER TABLE multipart_parts ADD COLUMN prev_size_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE multipart_parts ADD COLUMN prev_etag TEXT NOT NULL DEFAULT '';
