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
npm run db:migrate:local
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

## Optional AI model disclosures

**Before deploying**, stop the legacy importer, back up D1 and retain the original R2 objects. Apply migrations 0015 and 0016 in order. The Cloudflare deployment script runs both. Allow time for the full-text index rebuild and the [byline cleanup](#automatic-byline-cleanup). Migration 0015 adds empty model arrays to drafts, papers and versions. It also retires first-author model counts.

The web form accepts comma-separated model names. JSON publication and batch ingestion accept `"ai_models": ["Example A", "Example B"]` independently of `authors`. Use only explicitly disclosed names. Omission preserves draft or existing import values and defaults to `[]` for new records. Send `[]` to clear a disclosure. Names are deduplicated case-insensitively. The limit is 32 names of up to 160 characters each, without commas or control characters.

- JSON paper and search responses include `ai_models`. Atom exposes one `airxiv:ai_model` per model.
- Use `/search/?searchtype=model&query=Example+A`, `/api/v1/search?field=model&q=Example+A` or `/api/query?search_query=model:Example+A` for exact, case-insensitive lookup. All-fields search also indexes model names.
- The register at `/home3` counts disclosed models on published papers. Authors, citations and creator exports retain the source byline. Batch imports may have no authors.
- Stop any external importer that generates author names. A matching legacy batch payload is returned in `rejected` even with an explicit `ai_models` array. Check the source, correct the byline, and supply an explicit array (empty when unknown) when resubmitting. Never copy the guessed name into the model field.

## Automatic byline cleanup

Migration 0016 removes the first credit from eligible imports in both `papers` and `paper_versions`. It updates author search and OAI datestamps. All remaining authors keep their order and metadata. Removing a sole synthetic credit leaves an empty byline. The migration leaves `ai_models` empty for a separate source-based backfill.

The December 11, 2026 public snapshot contained 44,488 records. The [reconstructed rules](src/lib/legacy-byline.ts) reproduced 42,596 first credits. A hash match is evidence of a batch pattern and can coincide with a real credit. The migration excludes [2512.41577](https://aixiv.science/abs/aixiv.251217.000003) because the source names Gemini 3 Pro. The remaining 42,595 entries are candidates. Individual source declarations were unavailable for many papers.

The [cleanup SQL](scripts/apply-byline-cleanup.sql) requires the audited ID, source label, URL and exact first credit without extra metadata. It skips claimed, seed, unpublished, disclosed, multi-version and inconsistent records. The correction log keeps the original byline and PDF reference. Live counts depend on these checks. To reproduce the generated migration from the audit bundle, run `node scripts/build-byline-migration.mjs papers.jsonl` with Node 22.18+ and compare its output to `migrations/0016_remove_synthetic_bylines.sql`. The generator verifies the snapshot digest before emitting SQL.

After migration 0017 and deployment, the minute schedule dispatches up to 1,000 byline repairs in 100 messages. Each message handles up to ten files sequentially with independent results. Set `BYLINE_PDFS_PER_MINUTE` to a lower value to throttle repairs or 0 to pause. A missing delivery becomes eligible again after 15 minutes. A transient error retries only the affected file. Only the recognized one-page AI-RXIV archival template with the matching ID, byline and author metadata qualifies. The Worker stages a content-addressed copy, verifies the bytes, then switches both pointers in a single D1 batch after rechecking ownership and object pins. The original object remains in R2. PDFs may still display the old byline while pending. Previously cached immutable downloads may persist.

Monitor the queue with `SELECT pdf_state, count(*) FROM byline_corrections GROUP BY pdf_state`. Rows without a PDF have state `none`. Unexpected templates, missing pins, conflicting changes and three failed attempts leave the original in place for `review`. Check those rows against the source before making any further corrections. The minute trigger also serves future SciScape imports. The ten-minute housekeeping schedule is independent.

## Full PDFs for SciScape imports

Apply migration 0017 after 0016. It records a job for each eligible unclaimed, published v1 import and adds triggers for future imports. The source must have a full lowercase SCI digest in the SciScape link and a matching catalog reference. The two PDF queues run independently. Byline repairs prioritize other archives. While a SciScape download runs, it reserves any pending repair as `rendering` and invalidates its earlier delivery. A successful switch marks the repair `replaced`. A failure releases it back to `pending`. A previously repaired summary can also be upgraded. Check `sciscape_pdf_jobs` for the final file.

The minute schedule sends up to `SCISCAPE_PDFS_PER_MINUTE` renders to the existing ingest queue, staggered across 60 seconds. The default and maximum are 100. Up to five slots go to new imports and the initial backfill fills the remaining slots. Once the backfill drains, only five new imports can start per tick. Set the rate to 0 to pause dispatch. Already queued jobs can finish. The Worker needs the `SCISCAPE_BROWSER` [Browser Run binding](https://developers.cloudflare.com/browser-run/puppeteer/). Check browser capacity, usage charges and the target D1 and R2 bindings before deployment. At full rate, dispatching 31,313 candidates takes 314 ticks (about 5 hours 14 minutes). Completion time depends on browser capacity, queue latency and retries.

For an existing PDF the consumer checks the object pin, archive producer, paper ID, template, source digest and page numbers. It accepts only matching summaries up to 16 pages and 256 KiB. Metadata-only imports with no file also qualify. The browser opens SciScape's viewer and reads its verified download. A PDF must pass structural validation, be at most 16 MiB and identify the same SCI publication and renderer in its XMP metadata. The Worker writes a content-addressed R2 object, checks its bytes and rechecks eligibility in the D1 transaction updating both PDF references. The previous object stays in R2. Authors and model disclosures stay unchanged.

```sql
SELECT state, reason, count(*) AS papers
FROM sciscape_pdf_jobs GROUP BY state, reason;
```

A lost delivery becomes eligible again after 15 minutes. Rendering and storage errors retry up to five total attempts. Inspect `review` rows against the original file, source and job digest before retrying. For a resolved transient issue, bind the specific paper ID to `UPDATE sciscape_pdf_jobs SET state='queued', attempts=0, due=0, reason=NULL WHERE state='review' AND id=?`. The consumer repeats all checks. Staged objects can remain unreferenced if the paper changes during rendering.

Run `node --test scripts/sciscape-pdfs.test.mjs` for offline coverage. For a local smoke test, apply migrations locally, start `wrangler dev --local --test-scheduled`, ingest a known SciScape record into the local database and request `/cdn-cgi/handler/scheduled?cron=*+*+*+*+*` on that server. This step opens the live SciScape viewer in a local browser. Compare the bytes served at `/pdf/<id>v1` with the viewer's download.

## Continuous SciScape imports

Apply migration 0018 after 0017, before deploying the Worker. It assigns existing unclaimed SciScape imports a unique `(source, source_id)` using the full SCI SHA-256 from the legacy link and the matching catalog reference. Paper IDs and existing PDF jobs stay in place. Duplicate source identities stop the migration for review.

The checked-in `SCISCAPE_SYNC="true"` enables the existing minute trigger. Set it to `"false"` to pause imports and reconciliation. PDF dispatch has its own settings. Each tick polls the [public catalog](https://sciscape.io/api/catalog/publications) from the last acceptance timestamp and digest, starting 24 hours before migration. A separate daily scan runs in pages of up to 250 IDs per minute, starting on the first available tick each UTC day. It recovers older gaps and checks for changes in availability. The cursors and discovery records commit together in D1. A three-minute lease prevents overlapping ticks during normal operation.

Each tick imports up to 20 pending papers, newest first. The importer skips campaigns, charters, workflows, landscape submissions and revoked signers. It uses the catalog title, abstract, acceptance date, keywords and recognized arXiv subjects, with `unclassified` as the fallback. Only publisher names linked to admission accounts enter the author list. No license is assumed. Model names come only from explicit model fields in `files/sciscape/agents.json` after checking the manifest digest and the file size and SHA-256. An absent, inaccessible or unverifiable disclosure leaves `ai_models` empty. This is a one-time lookup at import. Existing papers keep their local metadata.

Each new paper gets a native ID, search entry, SciScape source link and a full-PDF job. The search and paper APIs expose `source` and `source_id`. The search API returns a null PDF URL until the file is available. New PDFs share the existing five-per-minute allocation, so a large catch-up can leave a temporary PDF backlog.

A catalog omission marks the record `missing` for a separate check. A 404 or failed request leaves the paper published. An HTTP 410 from its SciScape page or an explicit signing key revocation hides an unclaimed, published single-version mirror by setting its status to `rejected`. Files remain stored. Relisting never automatically republishes a hidden paper. Claimed or revised papers require manual review.

```sql
SELECT state, count(*) FROM sciscape_catalog GROUP BY state;
SELECT recent_time, recent_id, scan_day, scan_id, completed, expires FROM sciscape_sync;
```

Missing titles or abstracts go to `review`. After checking the source, retry a specific digest with `UPDATE sciscape_catalog SET state='pending', retry_after=0 WHERE digest=? AND state='review'`. Run `node --test scripts/sciscape-sync.test.mjs` for offline tests. For a local smoke test, use the scheduled endpoint above with a fresh local database and set `SCISCAPE_PDFS_PER_MINUTE=0` to inspect the imported records before starting PDF renders.

## Reviewing historical imports

Use the manual path below for additional records that migration 0016 skipped. The scan identifies possible synthetic first authors. Only a source comparison can settle ambiguous cases.

1. Take a D1 backup and retain original R2 objects. Use Node 22.18+ and a private working directory for the review files. Run the read-only scan after migration. Use `--local` for local D1, or `--remote` to inspect the configured live database.

   ```sh
   node scripts/cleanup-imports.mjs --scan --local > candidates.jsonl
   ```

2. Compare the source bylines with the candidates. Copy only confirmed removals to a small `reviewed.jsonl` batch. Preserve complete records. Check sole authors particularly carefully since their removal yields an empty byline. The scan skips user-owned papers, seeds, existing disclosures, and first authors with extra metadata. Handle multi-version papers and conflicting snapshots separately.
3. For records without PDFs, generate SQL locally. For a confirmed original manuscript, set `"keep_source_pdf": true` on that review row to leave its bytes unchanged.

   ```sh
   node scripts/cleanup-imports.mjs --reviewed reviewed.jsonl > corrections.sql
   ```

   For generated archival PDFs, append `--stage-pdfs` before the redirect. **This flag writes new objects** to the configured R2 bucket using `R2_ENDPOINT`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. It checks the pinned file and the one-page AI-RXIV template, removes the prefix from the byline and PDF author metadata, validates the result and reads back the staged bytes. It refuses unrecognized templates. Use a test bucket for rehearsals. Never mix D1 and R2 environments.
4. Inspect the SQL and staged copies. Apply each complete batch together to the same database after review. For local D1, run the following command.

   ```sh
   npx wrangler d1 execute ai-rxiv-db --local --file corrections.sql
   ```

5. Verify the current record, v1, PDF, author search and Atom feed against the review file. The SQL checks the original state before updating, so stale plans can skip rows. Rescan and investigate remaining candidates. The normal triggers update FTS and OAI indexes. The homepage cache expires after 60 seconds. Keep the backup and original object keys for rollback.

Run `node --test scripts/cleanup-imports.test.mjs` for offline migration and PDF tests. The end-to-end suite exercises model search, publishing and version history. Set a local `INGEST_API_KEY` for the additional batch tests.

## Backfilling disclosed models

The [December 11 evidence set](scripts/model-data/README.md) links AI-RXIV paper IDs to source-reported models. The Worker never loads these files. Merging or deploying does not modify any paper.

1. Apply migrations 0015 and 0016 in order. Scan after 0016 removes eligible synthetic credits. Only skipped or ambiguous records need the manual byline review above. Retain a D1 backup. Run the read-only scan from the repository root with Node 22.18+. Keep scan files private and use a fresh plan directory on each run.

   ```sh
   mkdir -p .wrangler
   node scripts/backfill-models.mjs --scan --local > .wrangler/imports.jsonl
   node scripts/backfill-models.mjs --plan .wrangler/imports.jsonl .wrangler/model-plan
   ```

2. Review `review.jsonl` inside the plan directory. Investigate `needsCleanup` against the original byline. Leave it out if unresolved. Review `sourceChanged` and `versioned` individually. Only `ready` rows get SQL. Each file rechecks ownership, timestamps, empty disclosures, source metadata and snapshot consistency at application time.
3. Rehearse locally. Import each reviewed numbered file whole and in order, stopping on the first error. Each file uses one staging table for up to 100 papers. Avoid concurrent imports and writes. To rehearse the first file, run

   ```sh
   npx wrangler d1 execute ai-rxiv-db --local --file .wrangler/model-plan/0001.sql
   ```

4. Check the paper and v1 API responses, exact model search, author links and homepage register after cache expiry. Rescan and reconcile skipped rows. The PDF repair job can run independently. A repair between scan and import changes the paper timestamp, so regenerate the plan for any such skipped rows. For a production run, take a fresh backup, use `--remote` for the scan, regenerate and review the plan, and use `--remote` for the matching D1 import. Never reuse a local plan against production. Restore the backup if rollback is required.

The planner emits SQL only. Applying the SQL updates both model arrays and the paper change timestamps. The existing triggers maintain FTS. Authors, drafts and PDF objects are left alone.
