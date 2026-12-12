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
  state TEXT NOT NULL DEFAULT 'queued',
  due INTEGER NOT NULL DEFAULT 0,
  token TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  old_key TEXT, old_etag TEXT, old_sha TEXT, old_size INTEGER,
  new_key TEXT, new_sha TEXT
) WITHOUT ROWID;
CREATE INDEX sciscape_pdf_due ON sciscape_pdf_jobs(due,id)
  WHERE state IN ('queued','sent','running');

-- Let 0016 finish its smaller byline repair first. Its fallback stays usable
-- during the render and is retained in R2 after the switch.
INSERT INTO sciscape_pdf_jobs(id,digest,state)
SELECT s.id,s.digest,CASE WHEN b.pdf_state='pending' THEN 'waiting' ELSE 'queued' END
FROM sciscape_pdf_sources s LEFT JOIN byline_corrections b ON b.id=s.id;

CREATE TRIGGER sciscape_after_repair AFTER UPDATE OF pdf_state ON byline_corrections
WHEN NEW.pdf_state IN ('corrected','review')
BEGIN
  UPDATE sciscape_pdf_jobs SET state='queued' WHERE id=NEW.id AND state='waiting';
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
  INSERT OR IGNORE INTO sciscape_pdf_jobs(id,digest)
    SELECT id,digest FROM sciscape_pdf_sources WHERE id=NEW.paper_id;
END;
