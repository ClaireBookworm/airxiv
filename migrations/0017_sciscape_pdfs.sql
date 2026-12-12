-- A full SCI digest at the end of the import comment is the only input to
-- rendering. Restrict the queue to unclaimed, consistent, single-version imports.
CREATE VIEW sciscape_pdf_sources AS
SELECT p.id, substr(p.comments,-64) AS digest, p.title,
       v.pdf_r2_key AS old_key, v.pdf_etag AS old_etag,
       coalesce(v.pdf_sha256,p.pdf_sha256) AS old_sha, v.size_bytes AS old_size
FROM papers p JOIN paper_versions v ON v.paper_id=p.id AND v.version=1
WHERE p.status='published' AND p.latest_version=1 AND p.is_seed=0 AND p.submitter_user_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM paper_versions WHERE paper_id=p.id AND version<>1)
  AND v.validation_status='valid' AND v.source_type<>'withdrawn'
  AND (v.title IS NULL OR v.title=p.title)
  AND (v.comments IS NULL OR v.comments=p.comments)
  AND (v.journal_ref IS NULL OR v.journal_ref=p.journal_ref)
  AND p.comments GLOB 'SciScape (sciscape.io) | *'
  AND substr(p.comments,-89,25)=' | https://sciscape.io/p/'
  AND substr(p.comments,-64) NOT GLOB '*[^a-f0-9]*'
  AND p.journal_ref='SciScape Research Catalog ('||substr(p.comments,-64,12)||')'
  AND p.pdf_r2_key IS v.pdf_r2_key
  AND (p.pdf_sha256 IS NULL OR v.pdf_sha256 IS NULL OR p.pdf_sha256=v.pdf_sha256)
  AND ((p.has_pdf=0 AND v.pdf_r2_key IS NULL AND v.pdf_etag IS NULL
        AND p.pdf_sha256 IS NULL AND v.pdf_sha256 IS NULL)
    OR (p.has_pdf=1 AND v.pdf_r2_key IS NOT NULL AND v.pdf_r2_key NOT LIKE 'sciscape/%'
        AND length(trim(v.pdf_etag))>0 AND coalesce(v.pdf_pages,0)<=16 AND v.size_bytes<=262144));

CREATE TABLE sciscape_pdf_jobs (
  id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  backfill INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'queued',
  due INTEGER NOT NULL DEFAULT 0,
  token TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  old_key TEXT, old_etag TEXT, old_sha TEXT, old_size INTEGER,
  new_key TEXT, new_sha TEXT
) WITHOUT ROWID;
CREATE INDEX sciscape_pdf_due ON sciscape_pdf_jobs(backfill,due,id)
  WHERE state IN ('queued','sent','running');

-- Existing imports get the initial backfill rate. New imports use the
-- lower ongoing rate even when they arrive during the backfill.
INSERT INTO sciscape_pdf_jobs(id,digest,backfill)
SELECT id,digest,1 FROM sciscape_pdf_sources;

-- Lease byline work in small groups. Repair other archives first so the
-- SciScape renderer has time to replace overlapping summaries directly.
ALTER TABLE byline_corrections ADD COLUMN pdf_token TEXT;
ALTER TABLE byline_corrections ADD COLUMN pdf_due INTEGER NOT NULL DEFAULT 0;
UPDATE byline_corrections SET pdf_due=unixepoch()
  WHERE pdf_state='pending' AND id IN (SELECT id FROM sciscape_pdf_jobs);
CREATE INDEX byline_pdf_due ON byline_corrections(pdf_due,attempts,id)
  WHERE pdf_state='pending';

-- Reserve the placeholder only while a render is in flight. The separate
-- byline repair can still run before dispatch or after a failed render.
-- Its writes all require pdf_state='pending', including for in-flight jobs.
CREATE TRIGGER sciscape_reserve_pdf AFTER UPDATE OF state ON sciscape_pdf_jobs
WHEN NEW.state='running'
BEGIN
  UPDATE byline_corrections SET pdf_state='rendering',pdf_token=NULL,pdf_due=0
    WHERE id=NEW.id AND pdf_state='pending';
END;

CREATE TRIGGER sciscape_release_pdf AFTER UPDATE OF state ON sciscape_pdf_jobs
WHEN NEW.state IN ('done','review','queued','sent') AND OLD.state IN ('running','applying')
BEGIN
  UPDATE byline_corrections
    SET pdf_state=CASE WHEN NEW.state='done' THEN 'replaced' ELSE 'pending' END
    WHERE id=NEW.id AND pdf_state='rendering';
END;

CREATE TRIGGER sciscape_on_import AFTER INSERT ON paper_versions WHEN NEW.version=1
BEGIN
  INSERT OR IGNORE INTO sciscape_pdf_jobs(id,digest)
    SELECT id,digest FROM sciscape_pdf_sources WHERE id=NEW.paper_id;
END;

-- The deploy script can pin legacy R2 objects after the migrations run.
CREATE TRIGGER sciscape_on_metadata
AFTER UPDATE OF comments,journal_ref,pdf_etag,validation_status ON paper_versions
WHEN NEW.version=1 AND NOT EXISTS (SELECT 1 FROM sciscape_pdf_jobs WHERE id=NEW.paper_id)
BEGIN
  INSERT OR IGNORE INTO sciscape_pdf_jobs(id,digest,backfill)
    SELECT id,digest,EXISTS (SELECT 1 FROM byline_corrections WHERE id=NEW.paper_id)
    FROM sciscape_pdf_sources WHERE id=NEW.paper_id;
END;
