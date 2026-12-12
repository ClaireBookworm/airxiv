-- No model disclosures are inferred from old bylines. Historical cleanup is reviewed separately.
ALTER TABLE papers ADD COLUMN ai_models_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(ai_models_json) = 'array');
ALTER TABLE paper_versions ADD COLUMN ai_models_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(ai_models_json) = 'array');
ALTER TABLE submissions ADD COLUMN ai_models_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(ai_models_json) = 'array');

-- Retire legacy first-author counts. The register reads only published disclosures.
DELETE FROM home_rollup WHERE kind = 'agent' OR (kind = 'meta' AND key = 'unregistered');
CREATE INDEX idx_papers_disclosed_models ON papers(ai_models_json, announced_date)
  WHERE status = 'published' AND ai_models_json <> '[]';

-- Include model names in all-fields search, keeping author-only matches independent.
DROP TRIGGER papers_ai;
DROP TRIGGER papers_ad;
DROP TRIGGER papers_au;
DROP TABLE papers_fts;
CREATE VIRTUAL TABLE IF NOT EXISTS papers_fts USING fts5(
  title,
  authors_text,
  ai_models_json,
  abstract,
  comments,
  journal_ref,
  categories_text,
  doi,
  report_no,
  acm_class,
  msc_class,
  content='papers',
  content_rowid='rowid',
  tokenize = 'porter unicode61',
  prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS papers_ai AFTER INSERT ON papers BEGIN
  INSERT INTO papers_fts(rowid, title, authors_text, ai_models_json, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class)
  VALUES (new.rowid, new.title, new.authors_text, new.ai_models_json, new.abstract, COALESCE(new.comments, ''), COALESCE(new.journal_ref, ''), new.categories_text, COALESCE(new.doi, ''), COALESCE(new.report_no, ''), COALESCE(new.acm_class, ''), COALESCE(new.msc_class, ''));
  UPDATE site_counters SET value = value + 1 WHERE name = 'papers';
END;

CREATE TRIGGER IF NOT EXISTS papers_ad AFTER DELETE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors_text, ai_models_json, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class)
  VALUES ('delete', old.rowid, old.title, old.authors_text, old.ai_models_json, old.abstract, COALESCE(old.comments, ''), COALESCE(old.journal_ref, ''), old.categories_text, COALESCE(old.doi, ''), COALESCE(old.report_no, ''), COALESCE(old.acm_class, ''), COALESCE(old.msc_class, ''));
  UPDATE site_counters SET value = MAX(0, value - 1) WHERE name = 'papers';
END;

-- Trigger fires ONLY when searchable text columns change (NOT on pdf_pages/pdf_size_bytes/status updates!)
CREATE TRIGGER IF NOT EXISTS papers_au AFTER UPDATE OF title, authors_text, ai_models_json, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors_text, ai_models_json, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class)
  VALUES ('delete', old.rowid, old.title, old.authors_text, old.ai_models_json, old.abstract, COALESCE(old.comments, ''), COALESCE(old.journal_ref, ''), old.categories_text, COALESCE(old.doi, ''), COALESCE(old.report_no, ''), COALESCE(old.acm_class, ''), COALESCE(old.msc_class, ''));
  INSERT INTO papers_fts(rowid, title, authors_text, ai_models_json, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class)
  VALUES (new.rowid, new.title, new.authors_text, new.ai_models_json, new.abstract, COALESCE(new.comments, ''), COALESCE(new.journal_ref, ''), new.categories_text, COALESCE(new.doi, ''), COALESCE(new.report_no, ''), COALESCE(new.acm_class, ''), COALESCE(new.msc_class, ''));
END;

INSERT INTO papers_fts(papers_fts) VALUES ('rebuild');
