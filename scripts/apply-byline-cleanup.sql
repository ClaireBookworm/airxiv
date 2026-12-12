
-- Freeze both sides of the update before touching either table. Keep the preimage
-- for review and pin any PDF work to the exact object present during migration.
CREATE TABLE byline_corrections (
  id TEXT PRIMARY KEY,
  credit TEXT NOT NULL,
  old_authors TEXT NOT NULL,
  new_authors TEXT NOT NULL,
  old_key TEXT,
  old_etag TEXT,
  old_sha TEXT,
  pdf_state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

INSERT INTO byline_corrections (id, credit, old_authors, new_authors, old_key, old_etag, old_sha, pdf_state)
SELECT p.id, c.credit, p.authors_json, json_remove(p.authors_json, '$[0]'),
       v.pdf_r2_key, v.pdf_etag, coalesce(v.pdf_sha256, p.pdf_sha256),
       CASE WHEN v.pdf_r2_key IS NULL THEN 'none'
            WHEN p.pdf_r2_key IS NOT v.pdf_r2_key OR coalesce(v.pdf_etag, '')=''
              OR (p.pdf_sha256 IS NOT NULL AND v.pdf_sha256 IS NOT NULL AND p.pdf_sha256<>v.pdf_sha256)
              OR v.size_bytes>262144 OR v.pdf_pages>1 THEN 'review'
            ELSE 'pending' END
FROM byline_candidates c
JOIN papers p ON p.id=c.id
JOIN paper_versions v ON v.paper_id=p.id AND v.version=1
WHERE p.status='published' AND p.is_seed=0 AND p.submitter_user_id IS NULL AND p.latest_version=1
  AND v.validation_status='valid' AND v.source_type<>'withdrawn'
  AND NOT EXISTS (SELECT 1 FROM paper_versions WHERE paper_id=p.id AND version<>1)
  AND p.ai_models_json='[]' AND v.ai_models_json='[]'
  AND (v.authors_json IS NULL OR v.authors_json=p.authors_json)
  AND (v.title IS NULL OR v.title=p.title)
  AND (v.comments IS NULL OR v.comments=p.comments)
  AND (v.journal_ref IS NULL OR v.journal_ref=p.journal_ref)
  AND substr(p.comments,1,length(c.source)+3)=c.source||' | '
  AND substr(p.comments,-length(c.url)-3)=' | '||c.url
  AND CASE WHEN json_valid(p.authors_json) THEN
    json_extract(p.authors_json,'$[0]')=json_object('name',c.credit)
    AND NOT EXISTS (SELECT 1 FROM json_each(p.authors_json) a
      WHERE CASE WHEN a.type='object' THEN json_type(a.value,'$.name') IS NOT 'text' ELSE 1 END)
  END;

DROP TABLE byline_candidates;
CREATE INDEX idx_byline_pending ON byline_corrections(attempts,id) WHERE pdf_state='pending';

UPDATE paper_versions SET authors_json=(SELECT new_authors FROM byline_corrections WHERE id=paper_id)
WHERE version=1 AND paper_id IN (SELECT id FROM byline_corrections);

-- Updating authors_text fires the FTS trigger. The OAI trigger advances the set index.
UPDATE papers SET
  authors_json=(SELECT new_authors FROM byline_corrections WHERE id=papers.id),
  authors_text=coalesce((SELECT group_concat(json_extract(a.value,'$.name'), ', ')
    FROM json_each(papers.authors_json) a WHERE a.key>0), ''),
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), oai_datestamp=date('now')
WHERE id IN (SELECT id FROM byline_corrections);
