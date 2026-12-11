-- AI-RXIV on Cloudflare D1 - Production Scalable Schema (v3 — Fixed-Point Audited)
-- External-content FTS5 (0% duplicated text), O(1) day-count rollups,
-- O(log N) prev/next indexes, epoch-ms sessions, email verification, password reset & atomic rate limits.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS papers (
  id TEXT PRIMARY KEY,                      -- e.g. '1706.03762' or 'hep-th/9901001'
  yymm TEXT NOT NULL,                       -- partition key e.g. '1706', '2612'
  seq_num INTEGER NOT NULL DEFAULT 0,
  latest_version INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  abstract TEXT NOT NULL,
  authors_json TEXT NOT NULL,               -- JSON array of {name, affiliation?, orcid?}
  authors_text TEXT NOT NULL,
  primary_category TEXT NOT NULL,
  categories_json TEXT NOT NULL,
  categories_text TEXT NOT NULL,
  comments TEXT,
  journal_ref TEXT,
  report_no TEXT,
  doi TEXT,
  msc_class TEXT,
  acm_class TEXT,
  license_uri TEXT NOT NULL DEFAULT 'https://ai-rxiv.org/licenses/nonexclusive-distrib/1.0/',
  submitter_user_id TEXT,
  submitter_name TEXT NOT NULL,
  submitter_email TEXT NOT NULL DEFAULT 'submitter@ai-rxiv.org',
  submitted_at TEXT NOT NULL,               -- ISO 8601 UTC timestamp of v1
  updated_at TEXT NOT NULL,                 -- ISO 8601 UTC timestamp of latest version
  announced_date TEXT NOT NULL,             -- YYYY-MM-DD mailing announcement date
  oai_datestamp TEXT NOT NULL DEFAULT '',   -- YYYY-MM-DD last harvest-visible change (insert/replace/withdraw/reject)
  status TEXT NOT NULL DEFAULT 'published', -- pending | published | withdrawn | rejected
  withdrawal_reason TEXT,
  is_seed INTEGER NOT NULL DEFAULT 0,       -- 1 only for dev/seed sample records
  has_pdf INTEGER NOT NULL DEFAULT 1,
  has_html INTEGER NOT NULL DEFAULT 0,
  has_src INTEGER NOT NULL DEFAULT 1,
  pdf_size_bytes INTEGER NOT NULL DEFAULT 0,
  pdf_pages INTEGER NOT NULL DEFAULT 0,
  pdf_sha256 TEXT,
  pdf_r2_key TEXT,
  src_r2_key TEXT,
  html_r2_key TEXT,
  blog_links_count INTEGER NOT NULL DEFAULT 0,
  dblp_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_papers_yymm_seq ON papers(yymm DESC, seq_num DESC);
CREATE INDEX IF NOT EXISTS idx_papers_announced ON papers(status, announced_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_papers_submitted ON papers(status, submitted_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_papers_vis_announced ON papers(announced_date DESC, id DESC) WHERE status IN ('published', 'withdrawn');
CREATE INDEX IF NOT EXISTS idx_papers_vis_announced_asc ON papers(announced_date ASC, id ASC) WHERE status IN ('published', 'withdrawn');
CREATE INDEX IF NOT EXISTS idx_papers_vis_submitted ON papers(submitted_at DESC, id DESC) WHERE status IN ('published', 'withdrawn');
CREATE INDEX IF NOT EXISTS idx_papers_oai_datestamp ON papers(oai_datestamp ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_papers_oai_vis ON papers(oai_datestamp ASC, id ASC) WHERE status IN ('published', 'withdrawn', 'rejected');
CREATE INDEX IF NOT EXISTS idx_papers_primary_cat ON papers(primary_category, announced_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_papers_doi ON papers(doi) WHERE doi IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_papers_submitter ON papers(submitter_user_id, submitted_at DESC) WHERE submitter_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS paper_versions (
  paper_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  submitted_at TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  pdf_r2_key TEXT,
  src_r2_key TEXT,
  pdf_sha256 TEXT,
  source_type TEXT NOT NULL DEFAULT 'pdf',
  validation_status TEXT NOT NULL DEFAULT 'valid', -- valid | pending | rejected
  title TEXT,
  authors_json TEXT,
  abstract TEXT,
  comments TEXT,
  PRIMARY KEY (paper_id, version),
  FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pv_pdf_r2_key ON paper_versions(pdf_r2_key) WHERE pdf_r2_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pv_src_r2_key ON paper_versions(src_r2_key) WHERE src_r2_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS paper_categories (
  paper_id TEXT NOT NULL,
  category TEXT NOT NULL,
  archive TEXT NOT NULL,
  group_id TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  announced_date TEXT NOT NULL,
  yymm TEXT NOT NULL,
  listing_type TEXT NOT NULL DEFAULT 'new', -- new | cross | replace
  PRIMARY KEY (paper_id, category),
  FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
);

-- Covering indexes for O(log N) subject listings, keyset pagination, and prev/next navigation
CREATE INDEX IF NOT EXISTS idx_pc_cat_date ON paper_categories(category, announced_date DESC, paper_id DESC);
CREATE INDEX IF NOT EXISTS idx_pc_arch_date ON paper_categories(archive, announced_date DESC, paper_id DESC);
CREATE INDEX IF NOT EXISTS idx_pc_group_date ON paper_categories(group_id, announced_date DESC, paper_id DESC);
CREATE INDEX IF NOT EXISTS idx_pc_cat_yymm ON paper_categories(category, yymm DESC, paper_id DESC);
CREATE INDEX IF NOT EXISTS idx_pc_arch_yymm ON paper_categories(archive, yymm DESC, paper_id DESC);
CREATE INDEX IF NOT EXISTS idx_pc_group_yymm ON paper_categories(group_id, yymm DESC, paper_id DESC);
CREATE INDEX IF NOT EXISTS idx_pc_cat_paperid ON paper_categories(category, paper_id);
CREATE INDEX IF NOT EXISTS idx_pc_arch_paperid ON paper_categories(archive, paper_id);

-- Precomputed per-day category/archive/group counts for O(1) listing date headers (single 10 GB D1 shard supports ~1M-3M papers; shard by YYMM for larger catalogs)
CREATE TABLE IF NOT EXISTS category_day_counts (
  subject TEXT NOT NULL,
  announced_date TEXT NOT NULL,
  yymm TEXT NOT NULL,
  paper_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subject, announced_date)
);

CREATE INDEX IF NOT EXISTS idx_cdc_subject_yymm ON category_day_counts(subject, yymm DESC, announced_date DESC);

-- Global counter table (avoids O(N) COUNT(*) on public /health and /status)
CREATE TABLE IF NOT EXISTS site_counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO site_counters (name, value) VALUES ('papers', 0), ('users', 0), ('ingest_jobs', 0);

-- External-content FTS5 index (0% duplicated text storage, O(1) rowid updates/deletes)
CREATE VIRTUAL TABLE IF NOT EXISTS papers_fts USING fts5(
  title,
  authors_text,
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
  INSERT INTO papers_fts(rowid, title, authors_text, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class)
  VALUES (new.rowid, new.title, new.authors_text, new.abstract, COALESCE(new.comments, ''), COALESCE(new.journal_ref, ''), new.categories_text, COALESCE(new.doi, ''), COALESCE(new.report_no, ''), COALESCE(new.acm_class, ''), COALESCE(new.msc_class, ''));
  UPDATE site_counters SET value = value + 1 WHERE name = 'papers';
END;

CREATE TRIGGER IF NOT EXISTS papers_ad AFTER DELETE ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors_text, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class)
  VALUES ('delete', old.rowid, old.title, old.authors_text, old.abstract, COALESCE(old.comments, ''), COALESCE(old.journal_ref, ''), old.categories_text, COALESCE(old.doi, ''), COALESCE(old.report_no, ''), COALESCE(old.acm_class, ''), COALESCE(old.msc_class, ''));
  UPDATE site_counters SET value = MAX(0, value - 1) WHERE name = 'papers';
END;

-- Trigger fires ONLY when searchable text columns change (NOT on pdf_pages/pdf_size_bytes/status updates!)
CREATE TRIGGER IF NOT EXISTS papers_au AFTER UPDATE OF title, authors_text, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class ON papers BEGIN
  INSERT INTO papers_fts(papers_fts, rowid, title, authors_text, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class)
  VALUES ('delete', old.rowid, old.title, old.authors_text, old.abstract, COALESCE(old.comments, ''), COALESCE(old.journal_ref, ''), old.categories_text, COALESCE(old.doi, ''), COALESCE(old.report_no, ''), COALESCE(old.acm_class, ''), COALESCE(old.msc_class, ''));
  INSERT INTO papers_fts(rowid, title, authors_text, abstract, comments, journal_ref, categories_text, doi, report_no, acm_class, msc_class)
  VALUES (new.rowid, new.title, new.authors_text, new.abstract, COALESCE(new.comments, ''), COALESCE(new.journal_ref, ''), new.categories_text, COALESCE(new.doi, ''), COALESCE(new.report_no, ''), COALESCE(new.acm_class, ''), COALESCE(new.msc_class, ''));
END;

-- User accounts, roles, and storage quotas
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',        -- user | moderator | admin
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  suffix TEXT NOT NULL DEFAULT '',
  affiliation TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  career_status TEXT NOT NULL DEFAULT 'Researcher',
  default_category TEXT NOT NULL DEFAULT 'cs.AI',
  home_page TEXT NOT NULL DEFAULT '',
  orcid TEXT NOT NULL DEFAULT '',
  is_endorser INTEGER NOT NULL DEFAULT 0,
  email_verified INTEGER NOT NULL DEFAULT 0,
  credential_version INTEGER NOT NULL DEFAULT 1,
  recovery_version INTEGER NOT NULL DEFAULT 1,
  storage_quota_bytes INTEGER NOT NULL DEFAULT 5368709120, -- 5 GB default per user
  storage_used_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TRIGGER IF NOT EXISTS users_ai AFTER INSERT ON users BEGIN
  UPDATE site_counters SET value = value + 1 WHERE name = 'users';
END;

CREATE TRIGGER IF NOT EXISTS users_ad AFTER DELETE ON users BEGIN
  UPDATE site_counters SET value = MAX(0, value - 1) WHERE name = 'users';
END;

-- Sessions using integer epoch-ms expiry (eliminates ISO vs SQLite datetime string comparison bugs)
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  credential_version INTEGER NOT NULL DEFAULT 1,
  csrf_token TEXT NOT NULL,
  user_agent TEXT,
  ip_prefix TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at_ms INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at_ms);

-- Single-use SHA-256-hashed password reset tokens
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Single-use SHA-256-hashed email verification tokens
CREATE TABLE IF NOT EXISTS email_verification_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_evt_user ON email_verification_tokens(user_id);

-- Personal Bearer API keys for autonomous AI agents & programmatic submissions (`airxiv_...`)
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  recovery_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id, revoked);

-- Strongly consistent atomic rate-limit counters (avoids KV eventual-consistency & 1 write/s limits)
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires ON rate_limits(expires_at_ms);

-- Multi-step paper submissions (also supports paper replacement v2/v3 via target_paper_id)
CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',     -- draft | files_uploaded | publishing | published | withdrawn
  publish_claim_id TEXT,
  draft_rev INTEGER NOT NULL DEFAULT 1,
  paper_id TEXT,
  target_paper_id TEXT,                     -- non-null when replacing an existing paper (v2, v3, ...)
  primary_category TEXT NOT NULL DEFAULT 'cs.AI',
  cross_categories_json TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL DEFAULT '',
  authors_json TEXT NOT NULL DEFAULT '[]',
  abstract TEXT NOT NULL DEFAULT '',
  comments TEXT NOT NULL DEFAULT '',
  report_no TEXT NOT NULL DEFAULT '',
  journal_ref TEXT NOT NULL DEFAULT '',
  doi TEXT NOT NULL DEFAULT '',
  msc_class TEXT NOT NULL DEFAULT '',
  acm_class TEXT NOT NULL DEFAULT '',
  license_uri TEXT NOT NULL DEFAULT 'https://ai-rxiv.org/licenses/nonexclusive-distrib/1.0/',
  policy_accepted INTEGER NOT NULL DEFAULT 0,
  author_certified INTEGER NOT NULL DEFAULT 0,
  pdf_r2_key TEXT,
  pdf_filename TEXT,
  pdf_size_bytes INTEGER NOT NULL DEFAULT 0,
  pdf_sha256 TEXT,
  src_r2_key TEXT,
  src_filename TEXT,
  src_size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_submissions_user ON submissions(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_submissions_status_updated ON submissions(status, updated_at);

-- Unique publication record per submission (makes duplicate publication physically impossible)
CREATE TABLE IF NOT EXISTS published_submissions (
  submission_id TEXT PRIMARY KEY,
  paper_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Durable, deduplicated R2 reclamation & single-refund ledger
CREATE TABLE IF NOT EXISTS r2_reclaims (
  r2_key TEXT PRIMARY KEY,
  user_id TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,
  ready_after_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_r2_reclaims_ready ON r2_reclaims(ready_after_ms);

-- Resumable multipart & direct presigned upload tracking
CREATE TABLE IF NOT EXISTS multipart_uploads (
  upload_id TEXT PRIMARY KEY,
  upload_protocol TEXT NOT NULL DEFAULT 'multipart', -- multipart | presign | direct
  r2_key TEXT NOT NULL,
  staging_r2_key TEXT,
  staging_expires_at_ms INTEGER,
  user_id TEXT NOT NULL,
  submission_id TEXT,
  file_kind TEXT NOT NULL DEFAULT 'pdf',
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/pdf',
  expected_size INTEGER NOT NULL DEFAULT 0,
  reserved_bytes INTEGER NOT NULL DEFAULT 0,
  uploaded_bytes INTEGER NOT NULL DEFAULT 0,
  part_count INTEGER NOT NULL DEFAULT 0,
  part_rev INTEGER NOT NULL DEFAULT 0,
  uploaded_parts_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'in_progress', -- in_progress | completing | completed | aborting | aborted
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mu_status_updated ON multipart_uploads(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_mu_staging_exp ON multipart_uploads(staging_expires_at_ms) WHERE staging_r2_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS multipart_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  etag TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (upload_id, part_number),
  FOREIGN KEY (upload_id) REFERENCES multipart_uploads(upload_id) ON DELETE CASCADE
);

-- Monotonic arXiv ID sequence generator per YYMM
CREATE TABLE IF NOT EXISTS id_counters (
  yymm TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0
);

-- Async Cloudflare Queue job tracking
CREATE TABLE IF NOT EXISTS ingest_jobs (
  id TEXT PRIMARY KEY,
  paper_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',    -- queued | processing | completed | failed
  payload_json TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_ingest_jobs_status ON ingest_jobs(status, created_at DESC);

CREATE TRIGGER IF NOT EXISTS ingest_jobs_ai AFTER INSERT ON ingest_jobs BEGIN
  UPDATE site_counters SET value = value + 1 WHERE name = 'ingest_jobs';
END;

-- Trackback blog links
CREATE TABLE IF NOT EXISTS trackbacks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  paper_id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  blog_name TEXT NOT NULL,
  excerpt TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_trackbacks_paper ON trackbacks(paper_id, created_at DESC);
