-- The pair is stable across title edits, retries and changes of publisher name.
ALTER TABLE papers ADD COLUMN source TEXT;
ALTER TABLE papers ADD COLUMN source_id TEXT CHECK (
  (source IS NULL AND source_id IS NULL) OR
  (source IS NOT NULL AND source_id IS NOT NULL AND length(source_id)>0 AND
    (source<>'sciscape' OR (length(source_id)=64 AND source_id NOT GLOB '*[^a-f0-9]*')))
);
CREATE UNIQUE INDEX paper_source_identity ON papers(source,source_id);

-- Only the trusted legacy import shape can supply an identity from text.
-- A duplicate fails this migration atomically rather than choosing a survivor.
CREATE VIEW legacy_sciscape_identity AS
SELECT id,substr(comments,-64) AS digest FROM papers
WHERE source IS NULL AND is_seed=0 AND submitter_user_id IS NULL
  AND comments GLOB 'SciScape (sciscape.io) | *'
  AND substr(comments,-89,25)=' | https://sciscape.io/p/'
  AND substr(comments,-64) NOT GLOB '*[^a-f0-9]*'
  AND journal_ref='SciScape Research Catalog ('||substr(comments,-64,12)||')';
UPDATE papers SET source='sciscape',source_id=substr(comments,-64)
WHERE id IN (SELECT id FROM legacy_sciscape_identity);

-- Keep the existing admin batch importer compatible with the earlier format.
CREATE TRIGGER legacy_sciscape_insert AFTER INSERT ON papers
WHEN NEW.source IS NULL AND NEW.comments GLOB 'SciScape (sciscape.io) | *'
BEGIN
  UPDATE papers SET source='sciscape',source_id=substr(comments,-64)
    WHERE id=NEW.id AND id IN (SELECT id FROM legacy_sciscape_identity WHERE id=NEW.id);
END;

-- Keep the existing 0017 jobs and triggers. PDF eligibility now uses the
-- stored identity even when a new catalog entry has no keywords or comments.
DROP VIEW sciscape_pdf_sources;
CREATE VIEW sciscape_pdf_sources AS
SELECT p.id, p.source_id AS digest, p.title,
       v.pdf_r2_key AS old_key, v.pdf_etag AS old_etag,
       coalesce(v.pdf_sha256,p.pdf_sha256) AS old_sha, v.size_bytes AS old_size
FROM papers p JOIN paper_versions v ON v.paper_id=p.id AND v.version=1
WHERE p.status='published' AND p.latest_version=1 AND p.is_seed=0 AND p.submitter_user_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM paper_versions WHERE paper_id=p.id AND version<>1)
  AND v.validation_status='valid' AND v.source_type<>'withdrawn'
  AND (v.title IS NULL OR v.title=p.title)
  AND (v.comments IS NULL OR v.comments=p.comments)
  AND (v.journal_ref IS NULL OR v.journal_ref=p.journal_ref)
  AND p.source='sciscape' AND p.source_id IS NOT NULL
  AND (p.comments IS NULL OR p.comments NOT LIKE 'SciScape (sciscape.io) | %'
       OR substr(p.comments,-64)=p.source_id)
  AND p.pdf_r2_key IS v.pdf_r2_key
  AND (p.pdf_sha256 IS NULL OR v.pdf_sha256 IS NULL OR p.pdf_sha256=v.pdf_sha256)
  AND ((p.has_pdf=0 AND v.pdf_r2_key IS NULL AND v.pdf_etag IS NULL
        AND p.pdf_sha256 IS NULL AND v.pdf_sha256 IS NULL)
    OR (p.has_pdf=1 AND v.pdf_r2_key IS NOT NULL AND v.pdf_r2_key NOT LIKE 'sciscape/%'
        AND length(trim(v.pdf_etag))>0 AND coalesce(v.pdf_pages,0)<=16 AND v.size_bytes<=262144));

-- A compact local inventory allows inexpensive keyset scans. Only missing
-- metadata requires a second catalog request. Preserve upstream microseconds.
CREATE TABLE sciscape_catalog (
  digest TEXT PRIMARY KEY,
  accepted_at TEXT NOT NULL,
  seen TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  retry_after INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX sciscape_pending ON sciscape_catalog(state,accepted_at DESC,digest);
INSERT INTO sciscape_catalog(digest,accepted_at,state)
SELECT source_id,submitted_at,'imported' FROM papers WHERE source='sciscape';

CREATE TABLE sciscape_sync (
  id INTEGER PRIMARY KEY CHECK(id=1),
  recent_time TEXT NOT NULL,
  recent_id TEXT NOT NULL DEFAULT '',
  scan_day TEXT NOT NULL DEFAULT '',
  scan_id TEXT NOT NULL DEFAULT '',
  completed TEXT NOT NULL DEFAULT '',
  lease TEXT, expires INTEGER NOT NULL DEFAULT 0
);
INSERT INTO sciscape_sync(id,recent_time)
VALUES(1,strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 day'));

-- Only an explicit block or revoked signing key can quarantine an unclaimed
-- mirror. Never erase a file, alter a claimed/versioned record or auto-restore
-- a locally moderated paper when the catalog starts listing it again.
CREATE TRIGGER sciscape_moderation AFTER UPDATE OF state ON sciscape_catalog
WHEN NEW.state IN ('blocked','revoked') AND OLD.state<>NEW.state
BEGIN
  UPDATE papers SET status='rejected',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    oai_datestamp=date('now')
  WHERE source='sciscape' AND source_id=NEW.digest AND status='published'
    AND latest_version=1 AND submitter_user_id IS NULL AND is_seed=0
    AND NOT EXISTS (SELECT 1 FROM paper_versions WHERE paper_id=papers.id AND version<>1);
END;

CREATE TRIGGER sciscape_hidden_rollups AFTER UPDATE OF status ON papers
WHEN OLD.source='sciscape' AND OLD.status='published' AND NEW.status='rejected'
  AND EXISTS (SELECT 1 FROM sciscape_catalog WHERE digest=OLD.source_id AND state IN ('blocked','revoked'))
BEGIN
  UPDATE home_rollup SET n=max(0,n-1)
    WHERE (kind='day' AND key=OLD.announced_date) OR (kind='source' AND key='sciscape');
END;
