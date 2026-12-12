#!/usr/bin/env node
/**
 * Bounded, cursor-paginated, throttle-resilient, cryptographically & structurally verified D1/R2 migration backfill.
 *
 * Performs ALL online data backfills in bounded keyset-paginated D1 HTTP `/query` calls (ZERO blocking imports,
 * ZERO full-table migration locks!):
 *  1. Backfills empty `papers.oai_datestamp` via indexed keyset pages.
 *  2. Backfills latest `paper_versions` bibliographic/category/page snapshots (migrations 0005/0006/0007).
 *  3. Backfills `paper_listings` (archive + group O(log N) index) and `category_published_counts`.
 *  4. Verifies EVERY unpinned publicly addressable `paper_versions` row (`TRIM(COALESCE(pdf_etag, '')) = ''`):
 *       - Validates BOTH `paper_versions.pdf_sha256` AND latest `papers.pdf_sha256` (fails closed on malformed/mismatch!)
 *       - Streams R2 object pinned with `If-Match: <etag>` to verify SHA-256 whenever stored
 *       - Runs high-capacity offline structural PDF validation (`maxReads: 4096, maxTreeNodes: 65536`, requiring `valid === true`)
 *       - Conditions every UPDATE on exact observed `(pdf_r2_key, size_bytes, pdf_sha256, validation_status='valid')`
 *       - Retries HTTP 429 & 5xx with `Retry-After` + exponential backoff
 *  5. Fail-closed deployment gate derived from the exact public serving predicate with strict D1 response validation.
 *
 * Requires Node.js >= 22.18 (native TypeScript execution).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { validatePdfBounded } from '../src/lib/pdf-validate.ts';

const args = new Set(process.argv.slice(2));
const isLocal = args.has('--local');
const isDryRun = args.has('--dry-run');
const allowUnresolved = args.has('--allow-unresolved');
const etagOnly = args.has('--etag-only');
const forceMetadata = args.has('--force-metadata');
const deferCheckpoint = args.has('--defer-checkpoint');

const endpoint = (process.env.R2_ENDPOINT || '').replace(/\/+$/, '');
const accessKeyId = process.env.R2_ACCESS_KEY_ID || '';
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || '';
const bucket = process.env.R2_BUCKET_NAME || 'ai-rxiv-pdfs';
const dbName = process.env.D1_DB_NAME || 'ai-rxiv-db';
const cfAccountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const cfApiToken = process.env.CLOUDFLARE_API_TOKEN || '';

let dbId = process.env.D1_DB_ID || '';
if (!dbId && !isLocal) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'wrangler.jsonc'), 'utf8'));
    dbId = cfg.d1_databases?.[0]?.database_id || '';
  } catch {
    // ignore
  }
}

if (!endpoint || !accessKeyId || !secretAccessKey) {
  console.error('Missing R2_ENDPOINT, R2_ACCESS_KEY_ID, or R2_SECRET_ACCESS_KEY in environment.');
  process.exit(1);
}
if (!isLocal && (!cfAccountId || !cfApiToken || !dbId)) {
  console.error('Missing CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, or D1_DB_ID for non-blocking remote D1 API.');
  process.exit(1);
}

const PAGE_SIZE = 100;
const R2_CONCURRENCY = 12;
const D1_UPDATE_CONCURRENCY = 2;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parse RFC 9110 Retry-After header (numeric delta-seconds OR HTTP-date) into ms (capped at 5 min). */
function parseRetryAfterMs(raw) {
  if (!raw) return 0;
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs > 0 ? Math.min(300_000, secs * 1000) : 0;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(300_000, delta) : 0;
  }
  return 0;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function rfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function normalizeHttpEtag(raw) {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '');
  return trimmed ? `"${trimmed}"` : '';
}

async function d1Query(sql, params = []) {
  if (isLocal) {
    const inlineSql = params.reduce((acc, p) => {
      const lit =
        p === null || p === undefined
          ? 'NULL'
          : typeof p === 'number'
            ? String(p)
            : `'${String(p).replace(/'/g, "''")}'`;
      return acc.replace('?', lit);
    }, sql);
    const out = execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', dbName, '--local', '--json', '--command', inlineSql],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, CI: 'true', WRANGLER_HIDE_BANNER: 'true' },
      }
    );
    const parsed = JSON.parse(out);
    if (!Array.isArray(parsed) || parsed.length !== 1 || parsed[0]?.success !== true || !Array.isArray(parsed[0].results)) {
      throw new Error(`Unexpected local D1 response: ${out.slice(0, 300)}`);
    }
    return { results: parsed[0].results, changes: Number(parsed[0].meta?.changes ?? 0) };
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccountId)}/d1/database/${encodeURIComponent(dbId)}/query`;
  for (let attempt = 1; attempt <= 10; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfApiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sql, params }),
      });
    } catch (err) {
      if (attempt === 10) throw err;
      await sleep(Math.min(30_000, 500 * 2 ** (attempt - 1)));
      continue;
    }

    if (res.status === 429 || res.status >= 500) {
      if (attempt === 10) {
        const txt = await res.text().catch(() => '');
        throw new Error(`D1 API failed after 10 attempts (HTTP ${res.status}): ${txt.slice(0, 300)}`);
      }
      const retryMs = parseRetryAfterMs(res.headers.get('retry-after'));
      const waitMs = retryMs > 0 ? retryMs : Math.min(60_000, 500 * 2 ** (attempt - 1));
      await sleep(waitMs);
      continue;
    }

    const data = await res.json();
    if (!res.ok || !data?.success || !Array.isArray(data.result) || data.result.length !== 1) {
      throw new Error(`D1 API query failed (${res.status}): ${JSON.stringify(data?.errors ?? data).slice(0, 300)}`);
    }
    const stmt = data.result[0];
    if (stmt?.success !== true || !Array.isArray(stmt.results)) {
      throw new Error(`D1 statement failed: ${JSON.stringify(stmt).slice(0, 300)}`);
    }
    return { results: stmt.results, changes: Number(stmt.meta?.changes ?? 0) };
  }
  throw new Error('D1 query retry loop exhausted');
}

async function signedR2Fetch(method, key, extraHeaders = {}) {
  const urlBase = new URL(endpoint);
  const host = urlBase.host;
  const encodedKey = key.split('/').map(rfc3986).join('/');
  const canonicalUri = `/${rfc3986(bucket)}/${encodedKey}`;

  for (let attempt = 1; attempt <= 8; attempt++) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex('');

    const headerMap = new Map([
      ['host', host],
      ['x-amz-content-sha256', payloadHash],
      ['x-amz-date', amzDate],
    ]);
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null) headerMap.set(k.toLowerCase(), String(v));
    }

    const sortedHdrs = [...headerMap.keys()].sort();
    const canonicalHeaders = sortedHdrs.map((k) => `${k}:${headerMap.get(k).trim()}\n`).join('');
    const signedHeaders = sortedHdrs.join(';');
    const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');

    const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, 'auto');
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    const reqHeaders = {};
    for (const [k, v] of headerMap.entries()) {
      if (k !== 'host') reqHeaders[k] = v;
    }
    reqHeaders['Authorization'] =
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    try {
      const res = await fetch(`${urlBase.origin}${canonicalUri}`, { method, headers: reqHeaders });
      if ((res.status === 429 || res.status >= 500) && attempt < 8) {
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after'));
        await sleep(retryMs > 0 ? retryMs : Math.min(30_000, 300 * 2 ** (attempt - 1)));
        continue;
      }
      return res;
    } catch (err) {
      if (attempt === 8) throw err;
      await sleep(Math.min(30_000, 300 * 2 ** (attempt - 1)));
    }
  }
  throw new Error('R2 fetch retry loop exhausted');
}

async function verifyRowAgainstR2(row) {
  try {
    return await verifyRowAgainstR2Inner(row);
  } catch (err) {
    // Any mid-stream transport/network disconnect enters the 3-pass transient retry loop from a fresh HEAD!
    return { status: 'error', reason: String(err) };
  }
}

async function verifyRowAgainstR2Inner(row) {
  const key = row.pdf_r2_key;

  const expectedDigests = [];
  for (const rawSha of [row.version_sha256, row.parent_sha256]) {
    if (rawSha !== null && rawSha !== undefined && String(rawSha).trim() !== '') {
      const clean = String(rawSha).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(clean)) {
        return { status: 'invalid_digest', reason: `Malformed stored SHA-256 (${clean.slice(0, 20)})` };
      }
      expectedDigests.push(clean);
    }
  }
  if (expectedDigests.length === 2 && expectedDigests[0] !== expectedDigests[1]) {
    return { status: 'sha_mismatch', reason: 'version_sha256 disagrees with parent_sha256' };
  }
  const requiredSha = expectedDigests[0] ?? null;

  const headRes = await signedR2Fetch('HEAD', key);
  if (headRes.status === 404) {
    return { status: 'missing' };
  }
  if (!headRes.ok) {
    return { status: 'error', reason: `HEAD HTTP ${headRes.status}` };
  }

  const httpEtag = normalizeHttpEtag(headRes.headers.get('etag'));
  const r2Size = Number(headRes.headers.get('content-length') ?? '0');
  if (!httpEtag || !Number.isFinite(r2Size) || r2Size < 64) {
    return { status: 'invalid', reason: `Invalid HEAD metadata (size=${r2Size}, etag=${httpEtag})` };
  }

  const dbSize = Number(row.size_bytes ?? 0);
  if (dbSize > 0 && dbSize !== r2Size) {
    return { status: 'size_mismatch', reason: `db=${dbSize} r2=${r2Size}` };
  }

  if (requiredSha) {
    const getRes = await signedR2Fetch('GET', key, { 'if-match': httpEtag });
    if (!getRes.ok || !getRes.body) {
      return { status: 'error', reason: `SHA stream GET failed (${getRes.status})` };
    }
    const hash = crypto.createHash('sha256');
    let streamed = 0;
    for await (const chunk of getRes.body) {
      hash.update(chunk);
      streamed += chunk.byteLength;
    }
    const actualSha = hash.digest('hex');
    if (streamed !== r2Size) {
      return { status: 'error', reason: `Truncated R2 stream (streamed=${streamed} expected=${r2Size})` };
    }
    if (actualSha !== requiredSha) {
      return { status: 'sha_mismatch', reason: `expected=${requiredSha.slice(0, 12)} actual=${actualSha.slice(0, 12)}` };
    }
  }

  // Offline high-capacity validation (4,096 reads, 65,536 page nodes) over If-Match-pinned Range reads!
  let transportErr = null;
  const validation = await validatePdfBounded(
    async (offset, length) => {
      const start = Math.max(0, Math.min(r2Size, offset));
      const end = Math.max(start, Math.min(r2Size - 1, start + length - 1));
      if (start >= r2Size || length <= 0) return new Uint8Array(0);
      const rangeRes = await signedR2Fetch('GET', key, {
        'if-match': httpEtag,
        range: `bytes=${start}-${end}`,
      });
      if (!rangeRes.ok) {
        transportErr = `Range GET HTTP ${rangeRes.status}`;
        throw new Error(transportErr);
      }
      return new Uint8Array(await rangeRes.arrayBuffer());
    },
    r2Size,
    {
      maxReads: 4096,
      maxTreeNodes: 65_536,
      maxXrefRows: 524_288,
      maxInflateTotal: 33_554_432,
      maxStreamInflateBytes: 16_777_216,
      isolatePooled: false,
    }
  ).catch((err) => {
    if (!transportErr) transportErr = String(err);
    return { valid: false, inconclusive: true, sizeBytes: r2Size, pageCount: 0, headerMagic: '', error: String(err) };
  });

  if (transportErr) {
    return { status: 'error', reason: transportErr };
  }
  if (!validation.valid) {
    return {
      status: validation.inconclusive ? 'inconclusive' : 'invalid',
      reason: validation.error || 'PDF structural check failed',
    };
  }

  return {
    status: 'verified',
    paperId: String(row.paper_id),
    version: Number(row.version),
    r2Key: key,
    observedDbSize: dbSize,
    observedVersionSha: row.version_sha256 ?? null,
    observedParentSha: row.parent_sha256 ?? null,
    verifiedSha: requiredSha,
    etag: httpEtag,
    size: r2Size,
    pageCount: validation.pageCount,
  };
}

async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function runKeysetMetadataBackfills() {
  if (isDryRun) return;

  // 1. ALWAYS repair any empty legacy oai_datestamp (indexed O(1) when 0 rows match — closes outgoing-writer cutover gap!)
  let oaiUpdated = 0;
  while (true) {
    const res = await d1Query(
      `UPDATE papers
       SET oai_datestamp = substr(COALESCE(NULLIF(updated_at, ''), announced_date), 1, 10)
       WHERE id IN (SELECT id FROM papers WHERE oai_datestamp = '' LIMIT 200)`
    );
    oaiUpdated += res.changes;
    if (res.changes < 200) break;
  }
  if (etagOnly) {
    if (oaiUpdated > 0) console.log('[Post-Cutover OAI Catch-Up]', { oaiUpdated });
    return;
  }

  // Check durable checkpoint so subsequent code-only deploys skip already-completed catalog sweeps in 1 D1 query!
  const CHECKPOINT_KEY = 'meta_backfill_v2';
  let pkCursor = '';
  if (!forceMetadata) {
    const cp = await d1Query(
      `SELECT cursor, completed FROM backfill_checkpoints WHERE key = ?`,
      [CHECKPOINT_KEY]
    );
    if (cp.results.length === 1 && Number(cp.results[0].completed) === 1) {
      console.log('[Metadata Backfill] Already completed (checkpoint meta_backfill_v2=1); skipping full catalog sweep.');
      return;
    }
    if (cp.results.length === 1 && cp.results[0].cursor) {
      pkCursor = String(cp.results[0].cursor);
      console.log(`[Metadata Backfill] Resuming from checkpoint cursor=${pkCursor}`);
    }
  }

  // 2. Strictly bounded primary-key page sweep (O(200) per D1 query — checkpointed every 5 pages!)
  //    Repairs latest paper_versions metadata snapshots, paper_listings, AND paper_set_index (OAI set index)!
  let snapUpdated = 0;
  let plInserted = 0;
  let psiInserted = 0;
  let pagesProcessed = 0;
  while (true) {
    const pkPage = await d1Query(
      `SELECT id FROM papers WHERE id > ? ORDER BY id ASC LIMIT 200`,
      [pkCursor]
    );
    if (pkPage.results.length === 0) break;
    const ids = pkPage.results.map((r) => String(r.id));
    const idsJson = JSON.stringify(ids);
    pkCursor = ids[ids.length - 1];
    pagesProcessed++;

    // 2a. Repair only rows in this 200-ID window that still have missing version snapshot fields
    const u = await d1Query(
      `UPDATE paper_versions
       SET license_uri = COALESCE(license_uri, (SELECT p.license_uri FROM papers p WHERE p.id = paper_versions.paper_id)),
           doi = COALESCE(doi, (SELECT p.doi FROM papers p WHERE p.id = paper_versions.paper_id)),
           journal_ref = COALESCE(journal_ref, (SELECT p.journal_ref FROM papers p WHERE p.id = paper_versions.paper_id)),
           report_no = COALESCE(report_no, (SELECT p.report_no FROM papers p WHERE p.id = paper_versions.paper_id)),
           primary_category = COALESCE(primary_category, (SELECT p.primary_category FROM papers p WHERE p.id = paper_versions.paper_id)),
           categories_json = COALESCE(categories_json, (SELECT p.categories_json FROM papers p WHERE p.id = paper_versions.paper_id)),
           comments = COALESCE(comments, (SELECT p.comments FROM papers p WHERE p.id = paper_versions.paper_id)),
           pdf_pages = COALESCE(pdf_pages, (SELECT p.pdf_pages FROM papers p WHERE p.id = paper_versions.paper_id)),
           pdf_sha256 = CASE WHEN TRIM(COALESCE(pdf_sha256, '')) = '' AND pdf_r2_key = (SELECT p.pdf_r2_key FROM papers p WHERE p.id = paper_versions.paper_id)
                             THEN (SELECT NULLIF(TRIM(p.pdf_sha256), '') FROM papers p WHERE p.id = paper_versions.paper_id)
                             ELSE pdf_sha256 END
       WHERE paper_id IN (SELECT value FROM json_each(?))
         AND version = (SELECT p.latest_version FROM papers p WHERE p.id = paper_versions.paper_id)
         AND (
           primary_category IS NULL OR categories_json IS NULL OR license_uri IS NULL OR pdf_pages IS NULL
           OR (TRIM(COALESCE(pdf_sha256, '')) = '' AND TRIM(COALESCE((SELECT p.pdf_sha256 FROM papers p WHERE p.id = paper_versions.paper_id), '')) != '')
           OR (doi IS NULL AND (SELECT p.doi FROM papers p WHERE p.id = paper_versions.paper_id) IS NOT NULL)
           OR (journal_ref IS NULL AND (SELECT p.journal_ref FROM papers p WHERE p.id = paper_versions.paper_id) IS NOT NULL)
           OR (report_no IS NULL AND (SELECT p.report_no FROM papers p WHERE p.id = paper_versions.paper_id) IS NOT NULL)
           OR (comments IS NULL AND (SELECT p.comments FROM papers p WHERE p.id = paper_versions.paper_id) IS NOT NULL)
         )`,
      [idsJson]
    );
    snapUpdated += u.changes;

    // 2b. Repair paper_listings (archive + group) for any missing/incomplete/misranked rows in this 200-ID window
    const needPl = await d1Query(
      `SELECT DISTINCT pc.paper_id FROM paper_categories pc
       WHERE pc.paper_id IN (SELECT value FROM json_each(?))
         AND (
           NOT EXISTS (SELECT 1 FROM paper_listings pl WHERE pl.subject = pc.archive AND pl.paper_id = pc.paper_id AND pl.yymm != '')
           OR NOT EXISTS (SELECT 1 FROM paper_listings pl WHERE pl.subject = pc.group_id AND pl.paper_id = pc.paper_id AND pl.yymm != '')
           OR (pc.is_primary = 1 AND EXISTS (
             SELECT 1 FROM paper_listings pl
             WHERE pl.subject = pc.archive AND pl.paper_id = pc.paper_id
               AND (pl.is_primary != 1 OR pl.list_rank != CASE pc.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END)
           ))
           OR (pc.is_primary = 1 AND EXISTS (
             SELECT 1 FROM paper_listings pl
             WHERE pl.subject = pc.group_id AND pl.paper_id = pc.paper_id
               AND (pl.is_primary != 1 OR pl.list_rank != CASE pc.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END)
           ))
         )`,
      [idsJson]
    );
    if (needPl.results.length > 0) {
      const plIdsJson = JSON.stringify(needPl.results.map((r) => String(r.paper_id)));
      const archRes = await d1Query(
        `INSERT INTO paper_listings (subject, paper_id, yymm, announced_date, list_rank, is_primary)
         SELECT archive, paper_id, MAX(yymm), MAX(announced_date),
                COALESCE(
                  MIN(CASE WHEN is_primary = 1 THEN CASE listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END END),
                  MIN(CASE listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END)
                ),
                MAX(is_primary)
         FROM paper_categories
         WHERE paper_id IN (SELECT value FROM json_each(?))
         GROUP BY archive, paper_id
         ON CONFLICT(subject, paper_id) DO UPDATE SET
           yymm = excluded.yymm,
           announced_date = excluded.announced_date,
           list_rank = excluded.list_rank,
           is_primary = excluded.is_primary`,
        [plIdsJson]
      );
      const grpRes = await d1Query(
        `INSERT INTO paper_listings (subject, paper_id, yymm, announced_date, list_rank, is_primary)
         SELECT group_id, paper_id, MAX(yymm), MAX(announced_date),
                COALESCE(
                  MIN(CASE WHEN is_primary = 1 THEN CASE listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END END),
                  MIN(CASE listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END)
                ),
                MAX(is_primary)
         FROM paper_categories
         WHERE paper_id IN (SELECT value FROM json_each(?))
         GROUP BY group_id, paper_id
         ON CONFLICT(subject, paper_id) DO UPDATE SET
           yymm = excluded.yymm,
           announced_date = excluded.announced_date,
           list_rank = excluded.list_rank,
           is_primary = excluded.is_primary`,
        [plIdsJson]
      );
      plInserted += archRes.changes + grpRes.changes;
    }

    // 2c. Repair paper_set_index (OAI category + archive sets) for any missing rows in this 200-ID window
    const needPsi = await d1Query(
      `SELECT DISTINCT pc.paper_id FROM paper_categories pc
       JOIN papers p ON p.id = pc.paper_id
       WHERE pc.paper_id IN (SELECT value FROM json_each(?))
         AND (
           NOT EXISTS (SELECT 1 FROM paper_set_index s WHERE s.set_spec = pc.category AND s.oai_datestamp = COALESCE(NULLIF(p.oai_datestamp, ''), pc.announced_date) AND s.paper_id = pc.paper_id)
           OR NOT EXISTS (SELECT 1 FROM paper_set_index s WHERE s.set_spec = pc.archive AND s.oai_datestamp = COALESCE(NULLIF(p.oai_datestamp, ''), pc.announced_date) AND s.paper_id = pc.paper_id)
         )`,
      [idsJson]
    );
    if (needPsi.results.length > 0) {
      const psiIdsJson = JSON.stringify(needPsi.results.map((r) => String(r.paper_id)));
      const catPsi = await d1Query(
        `INSERT OR IGNORE INTO paper_set_index (set_spec, oai_datestamp, paper_id)
         SELECT pc.category, COALESCE(NULLIF(p.oai_datestamp, ''), pc.announced_date), pc.paper_id
         FROM paper_categories pc
         JOIN papers p ON p.id = pc.paper_id
         WHERE pc.paper_id IN (SELECT value FROM json_each(?))`,
        [psiIdsJson]
      );
      const archPsi = await d1Query(
        `INSERT OR IGNORE INTO paper_set_index (set_spec, oai_datestamp, paper_id)
         SELECT DISTINCT pc.archive, COALESCE(NULLIF(p.oai_datestamp, ''), pc.announced_date), pc.paper_id
         FROM paper_categories pc
         JOIN papers p ON p.id = pc.paper_id
         WHERE pc.paper_id IN (SELECT value FROM json_each(?))`,
        [psiIdsJson]
      );
      psiInserted += catPsi.changes + archPsi.changes;
    }

    if (pagesProcessed % 5 === 0) {
      await d1Query(
        `INSERT INTO backfill_checkpoints (key, cursor, completed, updated_at)
         VALUES (?, ?, 0, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor, updated_at = datetime('now')`,
        [CHECKPOINT_KEY, pkCursor]
      );
    }
  }

  // 3b. Repair any existing category_day_counts.yymm mismatch from its authoritative announced_date
  await d1Query(
    `UPDATE category_day_counts
     SET yymm = substr(announced_date, 3, 2) || substr(announced_date, 6, 2)
     WHERE length(announced_date) = 10
       AND yymm != (substr(announced_date, 3, 2) || substr(announced_date, 6, 2))`
  );

  // 4. Atomic set-based category_published_counts recompute directly from current category_day_counts (zero race, handles zeros!)
  const upsertCounts = await d1Query(
    `INSERT INTO category_published_counts (subject, count)
     SELECT subject, MAX(0, COALESCE(SUM(paper_count), 0))
     FROM category_day_counts
     GROUP BY subject
     ON CONFLICT(subject) DO UPDATE SET count = excluded.count`
  );
  await d1Query(
    `UPDATE category_published_counts
     SET count = 0
     WHERE count > 0 AND subject NOT IN (SELECT DISTINCT subject FROM category_day_counts)`
  );
  if (deferCheckpoint) {
    // Pre-cutover sweep leaves completed=0 and resets cursor so the post-cutover run catches any late outgoing-writer snapshots before sealing completed=1!
    await d1Query(
      `INSERT INTO backfill_checkpoints (key, cursor, completed, updated_at)
       VALUES (?, '', 0, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET cursor = '', completed = 0, updated_at = datetime('now')`,
      [CHECKPOINT_KEY]
    );
  }

  console.log('[Metadata Backfill]', { oaiUpdated, snapUpdated, plInserted, psiInserted, subjectsSynced: upsertCounts.changes });
  return { ranSweep: true, finalCursor: pkCursor };
}

async function main() {
  const metaResult = await runKeysetMetadataBackfills();

  let cursorPaperId = '';
  let cursorVersion = 0;
  let totalScanned = 0;
  let totalUpdated = 0;
  const counts = {
    verified: 0,
    missing: 0,
    size_mismatch: 0,
    sha_mismatch: 0,
    invalid_digest: 0,
    inconclusive: 0,
    invalid: 0,
    error: 0,
  };

  const transientRetryRows = [];

  const applyVerifiedUpdates = async (verified) => {
    if (isDryRun || verified.length === 0) return 0;
    const updateResults = await mapPool(verified, D1_UPDATE_CONCURRENCY, async (u) => {
      const res = await d1Query(
        `UPDATE paper_versions
         SET pdf_etag = ?,
             pdf_sha256 = CASE WHEN TRIM(COALESCE(pdf_sha256, '')) = '' THEN ? ELSE pdf_sha256 END,
             size_bytes = CASE WHEN size_bytes = 0 THEN ? ELSE size_bytes END,
             pdf_pages = CASE WHEN pdf_pages IS NULL OR pdf_pages = 0 THEN ? ELSE pdf_pages END
         WHERE paper_id = ? AND version = ? AND pdf_r2_key = ?
           AND validation_status = 'valid'
           AND TRIM(COALESCE(pdf_etag, '')) = ''
           AND size_bytes = ?
           AND COALESCE(pdf_sha256, '') = COALESCE(?, '')
           AND EXISTS (
             SELECT 1 FROM papers p
             WHERE p.id = paper_versions.paper_id
               AND (
                 (paper_versions.version != p.latest_version AND COALESCE(p.pdf_r2_key, '') != paper_versions.pdf_r2_key)
                 OR COALESCE(p.pdf_sha256, '') = COALESCE(?, '')
               )
           )`,
        [
          u.etag,
          u.verifiedSha ?? null,
          u.size,
          u.pageCount,
          u.paperId,
          u.version,
          u.r2Key,
          u.observedDbSize,
          u.observedVersionSha,
          u.observedParentSha,
        ]
      );
      if (res.changes > 0) {
        // Also repair parent `papers` zero-size/pages/sha when this version is the current latest version & key!
        await d1Query(
          `UPDATE papers
           SET pdf_size_bytes = CASE WHEN pdf_size_bytes = 0 THEN ? ELSE pdf_size_bytes END,
               pdf_pages = CASE WHEN pdf_pages IS NULL OR pdf_pages = 0 THEN ? ELSE pdf_pages END,
               pdf_sha256 = CASE WHEN TRIM(COALESCE(pdf_sha256, '')) = '' THEN ? ELSE pdf_sha256 END
           WHERE id = ? AND latest_version = ? AND pdf_r2_key = ?
             AND COALESCE(pdf_sha256, '') = COALESCE(?, '')
             AND (pdf_size_bytes = 0 OR pdf_pages IS NULL OR pdf_pages = 0 OR TRIM(COALESCE(pdf_sha256, '')) = '')`,
          [
            u.size,
            u.pageCount,
            u.verifiedSha ?? null,
            u.paperId,
            u.version,
            u.r2Key,
            u.observedParentSha,
          ]
        );
      }
      return res.changes;
    });
    return updateResults.reduce((a, b) => a + b, 0);
  };

  while (true) {
    const page = await d1Query(
      `SELECT pv.paper_id, pv.version, pv.pdf_r2_key, pv.size_bytes, pv.pdf_pages,
              pv.pdf_sha256 AS version_sha256,
              CASE WHEN pv.version = p.latest_version OR COALESCE(p.pdf_r2_key, '') = pv.pdf_r2_key
                   THEN p.pdf_sha256 ELSE NULL END AS parent_sha256
       FROM paper_versions pv
       JOIN papers p ON p.id = pv.paper_id
       WHERE p.status IN ('published', 'withdrawn')
         AND pv.source_type != 'withdrawn'
         AND pv.validation_status = 'valid'
         AND pv.pdf_r2_key IS NOT NULL AND pv.pdf_r2_key != ''
         AND TRIM(COALESCE(pv.pdf_etag, '')) = ''
         AND (pv.paper_id > ? OR (pv.paper_id = ? AND pv.version > ?))
       ORDER BY pv.paper_id ASC, pv.version ASC
       LIMIT ?`,
      [cursorPaperId, cursorPaperId, cursorVersion, PAGE_SIZE]
    );

    const pageRows = page.results;
    if (pageRows.length === 0) break;
    totalScanned += pageRows.length;

    const last = pageRows[pageRows.length - 1];
    cursorPaperId = String(last.paper_id);
    cursorVersion = Number(last.version);

    const results = await mapPool(pageRows, R2_CONCURRENCY, verifyRowAgainstR2);
    const verified = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === 'verified') {
        counts.verified++;
        verified.push(r);
      } else if (r.status === 'error') {
        transientRetryRows.push(pageRows[i]);
        console.warn(`[RETRY-QUEUED error] ${pageRows[i].paper_id}v${pageRows[i].version} key=${pageRows[i].pdf_r2_key} ${r.reason || ''}`);
      } else {
        counts[r.status] = (counts[r.status] ?? 0) + 1;
        console.warn(`[SKIP ${r.status}] ${pageRows[i].paper_id}v${pageRows[i].version} key=${pageRows[i].pdf_r2_key} ${r.reason || ''}`);
      }
    }

    totalUpdated += await applyVerifiedUpdates(verified);
    console.log(`[Page] scanned=${totalScanned} updated=${totalUpdated} cursor=${cursorPaperId}v${cursorVersion}`);
  }

  // Up to 3 transient-error retry passes (with backoff) so brief R2 blips never fail the deployment gate!
  let pendingRetry = transientRetryRows;
  for (let pass = 1; pass <= 3 && pendingRetry.length > 0; pass++) {
    console.log(`[Transient Retry Pass ${pass}/3] retrying ${pendingRetry.length} rows after backoff...`);
    await sleep(pass * 3000);
    const retryResults = await mapPool(pendingRetry, Math.min(6, R2_CONCURRENCY), verifyRowAgainstR2);
    const verified = [];
    const stillErrored = [];
    for (let i = 0; i < retryResults.length; i++) {
      const r = retryResults[i];
      if (r.status === 'verified') {
        counts.verified++;
        verified.push(r);
      } else if (r.status === 'error') {
        stillErrored.push(pendingRetry[i]);
        console.warn(`[RETRY ${pass} error] ${pendingRetry[i].paper_id}v${pendingRetry[i].version} ${r.reason || ''}`);
      } else {
        counts[r.status] = (counts[r.status] ?? 0) + 1;
        console.warn(`[SKIP ${r.status}] ${pendingRetry[i].paper_id}v${pendingRetry[i].version} ${r.reason || ''}`);
      }
    }
    totalUpdated += await applyVerifiedUpdates(verified);
    pendingRetry = stillErrored;
  }
  counts.error += pendingRetry.length;

  // Idempotent parent-size/pages catch-up for any pinned latest version whose parent still has pdf_size_bytes = 0 (crash-safe!)
  if (!isDryRun) {
    await d1Query(
      `UPDATE papers
       SET pdf_size_bytes = (
             SELECT pv.size_bytes FROM paper_versions pv
             WHERE pv.paper_id = papers.id AND pv.version = papers.latest_version
               AND pv.pdf_r2_key = papers.pdf_r2_key AND pv.validation_status = 'valid' AND pv.size_bytes > 0
           ),
           pdf_pages = CASE
             WHEN pdf_pages IS NULL OR pdf_pages = 0 THEN COALESCE((
               SELECT pv.pdf_pages FROM paper_versions pv
               WHERE pv.paper_id = papers.id AND pv.version = papers.latest_version
                 AND pv.pdf_r2_key = papers.pdf_r2_key AND pv.validation_status = 'valid'
             ), pdf_pages)
             ELSE pdf_pages
           END
       WHERE pdf_size_bytes = 0
         AND EXISTS (
           SELECT 1 FROM paper_versions pv
           WHERE pv.paper_id = papers.id AND pv.version = papers.latest_version
             AND pv.pdf_r2_key = papers.pdf_r2_key AND pv.validation_status = 'valid'
             AND TRIM(COALESCE(pv.pdf_etag, '')) != '' AND pv.size_bytes > 0
         )`
    );
  }

  // Exact serving-predicate gate with STRICT response validation (never defaults missing count to 0!)
  const remaining = await d1Query(
    `SELECT COUNT(*) AS cnt
     FROM paper_versions pv
     JOIN papers p ON p.id = pv.paper_id
     WHERE p.status IN ('published', 'withdrawn')
       AND pv.source_type != 'withdrawn'
       AND pv.validation_status = 'valid'
       AND pv.pdf_r2_key IS NOT NULL AND pv.pdf_r2_key != ''
       AND TRIM(COALESCE(pv.pdf_etag, '')) = ''`
  );
  if (remaining.results.length !== 1 || remaining.results[0]?.cnt === undefined || remaining.results[0]?.cnt === null) {
    throw new Error(`Invalid deployment gate COUNT(*) result: ${JSON.stringify(remaining.results)}`);
  }
  const remainingServeable = Number(remaining.results[0].cnt);
  if (!Number.isInteger(remainingServeable) || remainingServeable < 0) {
    throw new Error(`Non-integer deployment gate COUNT(*): ${String(remaining.results[0].cnt)}`);
  }

  console.log('[Summary]', { totalScanned, totalUpdated, counts, remainingServeable, dryRun: isDryRun });

  if (!isDryRun && remainingServeable > 0 && !allowUnresolved) {
    console.error(
      `[FAIL-CLOSED] ${remainingServeable} publicly addressable valid paper_versions still lack verified pdf_etag! Aborting deployment gate.`
    );
    process.exit(2);
  }

  // Seal metadata checkpoint=1 ONLY AFTER BOTH metadata catch-up AND the final ETag deployment gate succeed!
  if (!isDryRun && !deferCheckpoint && metaResult?.ranSweep) {
    await d1Query(
      `INSERT INTO backfill_checkpoints (key, cursor, completed, updated_at)
       VALUES ('meta_backfill_v2', ?, 1, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor, completed = 1, updated_at = datetime('now')`,
      [metaResult.finalCursor ?? '']
    );
    console.log('[Metadata Backfill] Sealed checkpoint meta_backfill_v2=1 after gate passed.');
  }
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
