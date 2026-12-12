export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  PDF_BUCKET: R2Bucket;
  SESSIONS_KV: KVNamespace;
  CACHE_KV: KVNamespace;
  SCISCAPE_SYNC?: string;
  SCISCAPE_BROWSER?: import('@cloudflare/puppeteer').BrowserWorker;
  SCISCAPE_PDFS_PER_MINUTE?: string;
  BYLINE_PDFS_PER_MINUTE?: string;
  INGEST_QUEUE?: Queue<IngestQueueMessage>;
  SITE_NAME: string;
  PAPER_COUNT_DISPLAY: string;
  ENVIRONMENT: string;
  MAX_DIRECT_UPLOAD_BYTES: string;
  MULTIPART_CHUNK_BYTES: string;
  MAX_SUBMISSION_PDF_BYTES?: string;
  ALLOW_DEMO_SEED?: string;
  REQUIRE_EMAIL_VERIFICATION?: string;
  EMAIL_FROM?: string;
  PUBLIC_ORIGIN?: string;
  // Worker secrets (set via `wrangler secret put` — never in wrangler.jsonc)
  INGEST_API_KEY?: string;
  RESEND_API_KEY?: string;
  R2_ENDPOINT?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
}

export interface IngestQueueMessage {
  jobId?: string;
  jobType: 'byline_pdf' | 'sciscape_pdf' | 'validate_pdf' | 'index_paper' | 'bulk_ingest' | 'reclaim_r2' | 'expire_upload';
  paperId?: string;
  paperIds?: string[];
  version?: number;
  r2Key?: string;
  uploadId?: string;
}

export interface AuthorEntry {
  name: string;
  affiliation?: string;
  orcid?: string;
}

export interface PaperRow {
  source: string | null;
  source_id: string | null;
  id: string;
  yymm: string;
  seq_num: number;
  latest_version: number;
  title: string;
  abstract: string;
  ai_models_json: string;
  authors_json: string;
  authors_text: string;
  primary_category: string;
  categories_json: string;
  categories_text: string;
  comments: string | null;
  journal_ref: string | null;
  report_no: string | null;
  doi: string | null;
  msc_class: string | null;
  acm_class: string | null;
  license_uri: string;
  submitter_user_id: string | null;
  submitter_name: string;
  submitter_email: string;
  submitted_at: string;
  updated_at: string;
  announced_date: string;
  oai_datestamp: string;
  status: string;
  withdrawal_reason: string | null;
  is_seed: number;
  has_pdf: number;
  has_html: number;
  has_src: number;
  pdf_size_bytes: number;
  pdf_pages: number;
  pdf_sha256: string | null;
  pdf_r2_key: string | null;
  src_r2_key: string | null;
  html_r2_key: string | null;
  blog_links_count: number;
  dblp_url: string | null;
  created_at: string;
}

export interface PaperVersionRow {
  paper_id: string;
  version: number;
  submitted_at: string;
  size_bytes: number;
  pdf_r2_key: string | null;
  src_r2_key: string | null;
  pdf_sha256: string | null;
  source_type: string;
  validation_status: string;
  title: string | null;
  ai_models_json: string;
  authors_json: string | null;
  abstract: string | null;
  comments: string | null;
  license_uri?: string | null;
  doi?: string | null;
  journal_ref?: string | null;
  report_no?: string | null;
  primary_category?: string | null;
  categories_json?: string | null;
  pdf_etag?: string | null;
  pdf_pages?: number | null;
}

export interface UserRow {
  id: string;
  username: string;
  email: string;
  password_hash: string;
  password_salt: string;
  role: string;
  first_name: string;
  last_name: string;
  suffix: string;
  affiliation: string;
  country: string;
  career_status: string;
  default_category: string;
  home_page: string;
  orcid: string;
  is_endorser: number;
  email_verified: number;
  credential_version: number;
  recovery_version: number;
  storage_quota_bytes: number;
  storage_used_bytes: number;
  created_at: string;
  updated_at: string;
}

export interface SessionData {
  sessionId: string;
  userId: string;
  username: string;
  email: string;
  role: string;
  firstName: string;
  lastName: string;
  emailVerified: boolean;
  csrfToken: string;
  expiresAtMs: number;
}

export interface SubmissionRow {
  id: string;
  user_id: string;
  status: string;
  publish_claim_id: string | null;
  draft_rev: number;
  paper_id: string | null;
  target_paper_id: string | null;
  target_base_version: number | null;
  primary_category: string;
  cross_categories_json: string;
  title: string;
  ai_models_json: string;
  authors_json: string;
  abstract: string;
  comments: string;
  report_no: string;
  journal_ref: string;
  doi: string;
  msc_class: string;
  acm_class: string;
  license_uri: string;
  policy_accepted: number;
  author_certified: number;
  pdf_r2_key: string | null;
  pdf_filename: string | null;
  pdf_size_bytes: number;
  pdf_sha256: string | null;
  pdf_etag?: string | null;
  pdf_pages?: number;
  src_r2_key: string | null;
  src_filename: string | null;
  src_size_bytes: number;
  created_at: string;
  updated_at: string;
}
