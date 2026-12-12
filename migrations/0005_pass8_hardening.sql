-- AI-RXIV Migration 0005: Pass-8 Version Bibliographic Snapshots (schema-only; keyset backfill runs via scripts/backfill-pdf-etags.mjs)

ALTER TABLE paper_versions ADD COLUMN doi TEXT;
ALTER TABLE paper_versions ADD COLUMN journal_ref TEXT;
ALTER TABLE paper_versions ADD COLUMN report_no TEXT;
