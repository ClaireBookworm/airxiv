-- AI-RXIV Migration 0008: Pass-12 Submission Validated ETag & Page Count Pinning

ALTER TABLE submissions ADD COLUMN pdf_etag TEXT;
ALTER TABLE submissions ADD COLUMN pdf_pages INTEGER NOT NULL DEFAULT 0;
