# arXiv.org on Cloudflare (Workers + D1 + R2 + KV + Queues)

A pixel-exact rebuild of **arxiv.org** running 100% on the Cloudflare developer platform — zero Vercel or external origin required — engineered for global edge performance and massive-scale PDF storage and distribution.

## Pixel Fidelity (Verified via Headless Chromium against live `arxiv.org`)

| Page | Viewport | Pixel Diff vs live `arxiv.org` |
|---|---|---|
| Homepage (`/`) | 1440×900 | **0.00%** |
| Homepage Mobile (`/`) | 390×844 | **0.00%** |
| Login (`/login`) | 1440×900 | **0.00%** |
| Paper Abstract (`/abs/1706.03762`) | 1440×900 | **0.02%** |
| Advanced Search (`/search/advanced`) | 1440×900 | Verified visually pixel-matched |
| Subject Listings (`/list/:cat/recent`, `/new`) | 1440×900 | Identical chrome/DOM (diff only from live paper rows) |

## Scalable Cloudflare-Only Architecture (Designed for 100M+ PDFs)

| Layer | Cloudflare Service | Scaling & Performance Design |
|---|---|---|
| **Compute & SSR** | **Cloudflare Workers + Static Assets** | Hono SSR app + self-hosted IBM Plex / STIX Two Math fonts, CSS, and SVGs served from 300+ global edge PoPs. |
| **Massive PDF & Source Storage** | **Cloudflare R2 (`PDF_BUCKET`)** | **Zero egress fees**. Deterministic 256-shard key prefix (`pdf/{shard2}/{yymm}/{id}v{v}.pdf`, `src/{shard2}/{yymm}/{id}v{v}.tar.gz`) prevents hot-prefix bottlenecks at 100M+ objects. |
| **Large PDF Streaming** | **R2 Range Reads + Edge Cache API** | Zero-copy `ReadableStream` streaming with `HTTP 206 Partial Content`, `Accept-Ranges: bytes`, `ETag` / `304 Not Modified`, and `Cache-Control: immutable` on versioned URLs (`vN`). Never buffers full PDFs in Worker RAM. |
| **Large PDF Uploads** | **Direct-to-R2 Resumable Multipart API** | `POST /api/v1/uploads/init` → `PUT /api/v1/uploads/:id/part?partNumber=N` → `POST /api/v1/uploads/:id/complete` streams chunks directly to R2 (`multipartUpload.uploadPart`), validating `%PDF-` magic headers via a 16-byte range read. Handles multi-GB submissions within 128 MB Worker RAM. |
| **Metadata & Full-Text Search** | **Cloudflare D1 (SQLite + FTS5)** | Covering composite indexes on `(category, announced_date DESC, paper_id DESC)` for O(log N) subject listings, Porter-stemmed FTS5 search (`papers_fts`), atomic monotonic `YYMM.NNNNN` ID allocator (`id_counters`), and horizontal year-shard router (`getShardDb(env, yymm)` supporting `DB_2026`, `DB_2025`, … bindings beyond 10M+ rows). |
| **Auth, Sessions & Rate Limits** | **Cloudflare KV (`SESSIONS_KV`, `CACHE_KV`)** | Web Crypto PBKDF2-SHA256 (100k iterations, per-user salt, constant-time compare), HttpOnly `SameSite=Lax` cookies, CSRF protection, KV-cached sessions for sub-ms edge auth, and KV sliding-window rate limiting. |
| **Async Ingestion Pipeline** | **Cloudflare Queues (`INGEST_QUEUE`)** | Async post-upload `%PDF-` verification, streaming page-count scanning, and durable retry tracking (`ingest_jobs`), plus `/api/v1/ingest/batch` for high-throughput backfill. |

## Implemented Routes & APIs

- **Browse & Read**: `/`, `/abs/:id`, `/abs/:idvN`, `/pdf/:id`, `/pdf/:id.pdf`, `/src/:id`, `/html/:id`, `/format/:id`, `/bibtex/:id`, `/list/:subject/new`, `/list/:subject/recent`, `/list/:subject/YYYY-MM`, `/archive/:archive`, `/catchup`, `/prevnext`, `/tb/:id`, `/auth/show-endorsers/:id`
- **Search**: `/search/`, `/search/:archive`, `/search/advanced` (boolean `AND`/`OR`/`NOT`, field-scoped queries, subject checkboxes, date ranges, show/hide abstracts, pagination, sorting)
- **Authentication & Accounts**: `/login`, `/logout`, `/user/register`, `/user/lost_password`, `/user` (dashboard), `/user/profile`
  - Seeded demo account: **`demo`** / **`demo1234`** (or register any new account at `/user/register`)
- **Paper Submission**: `/submit`, `/submit/new`, `/submit/:id` (direct-to-R2 chunked multipart PDF uploader + instant monotonic arXiv ID assignment)
- **External / Harvester APIs**:
  - Official arXiv Atom 1.0 API: `GET /api/query?search_query=all:transformer&max_results=10` or `?id_list=1706.03762`
  - OAI-PMH 2.0 Harvester: `GET /oai2?verb=Identify|ListSets|ListRecords|GetRecord`
  - Modern JSON API: `/api/v1/health`, `/api/v1/search`, `/api/v1/papers/:id`, `/api/v1/uploads/*`, `/api/v1/ingest/batch`
- **Info & Status**: `/about`, `/about/donate`, `/about/major_funders`, `/about/ourmembers`, `/about/people`, `/help`, `/help/api`, `/help/submit`, `/help/license`, `/help/policies/privacy_policy`, `/status`

## Local Development & Verification

```bash
npm install
npx wrangler d1 migrations apply arxiv-db --local
npm run dev          # Starts full local Workers + D1 + R2 + KV + Queues on http://127.0.0.1:8787
npm run test:e2e     # Runs full E2E auth, 6.5 MB multipart R2 upload, Range streaming & API checks
npm run test:visual  # Runs Playwright pixelmatch comparison against live https://arxiv.org
```

## One-Command Production Deployment to Cloudflare

Provide a Cloudflare API Token with **Workers Scripts, D1, R2, KV, and Queues Edit** permissions:

```bash
export CLOUDFLARE_API_TOKEN="your-cloudflare-api-token"
./scripts/deploy-cf.sh
```

The script automatically provisions `arxiv-db` (D1), `arxiv-pdfs` (R2), `SESSIONS_KV` + `CACHE_KV` (KV), and `arxiv-ingest-queue` (Queues), updates `wrangler.jsonc`, applies remote D1 migrations, and deploys the Worker + static assets to Cloudflare's global edge.
