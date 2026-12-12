import type { Env, PaperRow, PaperVersionRow, SubmissionRow, UserRow } from '../types';
import {
  ARCHIVE_MAP,
  CATEGORY_MAP,
  GROUP_MAP,
  getArchiveForCategory,
  getGroupForCategory,
} from '../lib/taxonomy';
import { extractYymm, pdfKeyForPaper, srcKeyForPaper, validatePdfInR2, verifyR2PdfWithDigests } from '../lib/storage';
import { parseAuthors, parseCategories } from '../lib/format';
import { bumpHomeRollup, invalidateHomeCache } from './home';
import { NATIVE_ID_RE, NATIVE_PREFIX, normalizePaperId } from '../lib/ids';

export interface ParsedPaperId {
  canonicalId: string;
  requestedVersion: number | null;
  invalid?: boolean;
}

export function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function parseIntParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function parseArxivId(raw: string): ParsedPaperId {
  const decoded = safeDecode(raw);
  if (!decoded) return { canonicalId: '', requestedVersion: null, invalid: true };
  let clean = decoded.trim();
  clean = normalizePaperId(clean).replace(/\.pdf$/i, '');
  if (!clean || clean.length > 64 || /[\x00-\x1f\s]/.test(clean)) {
    return { canonicalId: '', requestedVersion: null, invalid: true };
  }
  const m = clean.match(/^(.+?)v(\d+)$/i);
  if (m) {
    const v = Number.parseInt(m[2], 10);
    if (!Number.isFinite(v) || v < 1 || v > 9999) {
      return { canonicalId: m[1], requestedVersion: -1, invalid: true };
    }
    return { canonicalId: m[1], requestedVersion: v };
  }
  return { canonicalId: clean, requestedVersion: null };
}

export async function getPaperById(
  env: Env,
  rawId: string
): Promise<{
  paper: PaperRow;
  versions: PaperVersionRow[];
  version: number;
  explicitVersion: boolean;
} | null> {
  const { canonicalId, requestedVersion, invalid } = parseArxivId(rawId);
  if (invalid || !canonicalId) return null;

  const paper = await env.DB.prepare(
    `SELECT * FROM papers WHERE id = ? AND status IN ('published', 'withdrawn')`
  )
    .bind(canonicalId)
    .first<PaperRow>();

  if (!paper) return null;

  // Strict version check: requesting v999 when latest is v7 MUST return null (404)
  if (requestedVersion !== null && (requestedVersion < 1 || requestedVersion > paper.latest_version)) {
    return null;
  }

  const version = requestedVersion ?? paper.latest_version;

  // Fetch ONLY the active version's full snapshot by PK + a narrow history projection (capped at 200)
  // Gate strictly on validation_status = 'valid' so neither pending nor rejected versions leak publicly!
  const [activeV, versionsRes] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM paper_versions WHERE paper_id = ? AND version = ? AND validation_status = 'valid'`
    )
      .bind(canonicalId, version)
      .first<PaperVersionRow>(),
    env.DB.prepare(
      `SELECT paper_id, version, submitted_at, size_bytes, pdf_r2_key, src_r2_key, pdf_sha256,
              source_type, validation_status, NULL AS title, NULL AS authors_json, ai_models_json, NULL AS abstract,
              comments, license_uri, doi, journal_ref, report_no, primary_category, categories_json,
              pdf_etag, pdf_pages
       FROM paper_versions
       WHERE paper_id = ? AND validation_status = 'valid'
       ORDER BY version ASC
       LIMIT 205`
    )
      .bind(canonicalId)
      .all<PaperVersionRow>(),
  ]);

  const versions = versionsRes.results ?? [];

  // Explicit version requests MUST match an actual validated, non-quarantined version row!
  if (requestedVersion !== null && !activeV) {
    return null;
  }

  // When an explicit historical version is requested, return THAT version's exact snapshotted metadata
  // (never retroactively attributing a later version's categories, license, DOI, journal_ref, report_no, comments, pages, size, or SHA-256!)
  const vCategoriesJson =
    requestedVersion !== null && activeV
      ? (activeV.categories_json ?? (version === paper.latest_version ? paper.categories_json : '[]'))
      : paper.categories_json;
  const effectivePaper: PaperRow =
    requestedVersion !== null && activeV
      ? {
          ...paper,
          title: activeV.title || paper.title,
          authors_json: activeV.authors_json || paper.authors_json,
          ai_models_json: activeV.ai_models_json,
          abstract: activeV.abstract || paper.abstract,
          primary_category: activeV.primary_category ?? (version === paper.latest_version ? paper.primary_category : ''),
          categories_json: vCategoriesJson,
          categories_text: parseCategories(vCategoriesJson).join(' '),
          comments: activeV.comments ?? null,
          doi: activeV.doi ?? null,
          journal_ref: activeV.journal_ref ?? null,
          report_no: activeV.report_no ?? null,
          license_uri: activeV.license_uri ?? (version === paper.latest_version ? paper.license_uri : ''),
          pdf_size_bytes: activeV.size_bytes ?? paper.pdf_size_bytes,
          pdf_pages: activeV.pdf_pages ?? (version === paper.latest_version ? paper.pdf_pages : 0),
          pdf_sha256: activeV.pdf_sha256 ?? null,
        }
      : paper;

  return {
    paper: effectivePaper,
    versions,
    version,
    explicitVersion: requestedVersion !== null,
  };
}

/**
 * Strongly consistent single-query PK+version pointer lookup for PDF streaming.
 * Enforces visibility, withdrawal, and per-version quarantine (`validation_status != 'rejected'`)
 * authoritatively on every lookup without KV staleness or KV 1-write/sec hotspots.
 */
export async function getPdfPointerCached(
  env: Env,
  rawId: string
): Promise<{
  paperId: string;
  version: number;
  r2Key: string;
  expectedEtag: string | null;
  isSeed: boolean;
  explicitVersion: boolean;
} | null> {
  const parsed = parseArxivId(rawId);
  if (parsed.invalid || !parsed.canonicalId) return null;

  const row = await env.DB.prepare(
    `SELECT p.id, p.latest_version, p.status, p.is_seed, p.pdf_r2_key,
            pv.version AS v_num, pv.pdf_r2_key AS v_pdf_key, pv.pdf_etag AS v_pdf_etag,
            pv.source_type AS v_source_type, pv.validation_status AS v_val_status
     FROM papers p
     LEFT JOIN paper_versions pv
       ON pv.paper_id = p.id
      AND pv.version = COALESCE(?, p.latest_version)
     WHERE p.id = ? AND p.status IN ('published', 'withdrawn')`
  )
    .bind(parsed.requestedVersion, parsed.canonicalId)
    .first<{
      id: string;
      latest_version: number;
      status: string;
      is_seed: number;
      pdf_r2_key: string | null;
      v_num: number | null;
      v_pdf_key: string | null;
      v_pdf_etag: string | null;
      v_source_type: string | null;
      v_val_status: string | null;
    }>();

  if (!row) return null;

  const explicitVersion = parsed.requestedVersion !== null;
  if (explicitVersion && (parsed.requestedVersion! < 1 || parsed.requestedVersion! > row.latest_version)) {
    return null;
  }

  const version = parsed.requestedVersion ?? row.latest_version;

  // Require an actual validated paper_versions row (no unversioned fallback!)
  if (row.v_num === null) return null;

  // Enforce withdrawal & per-version validation/quarantine!
  if (row.v_source_type === 'withdrawn' || row.v_val_status === 'rejected' || row.v_val_status === 'pending') {
    return null;
  }
  if (!explicitVersion && row.status === 'withdrawn') {
    return null;
  }

  // In production (`ALLOW_DEMO_SEED !== 'true'`), strictly require a non-empty `pdf_etag` pin!
  // Unpinned legacy rows (NULL or empty string) are held fail-closed (404) until backfilled & reconciled against R2!
  const isDemoMode = env.ALLOW_DEMO_SEED === 'true';
  const pinnedEtag = row.v_pdf_etag && row.v_pdf_etag.trim() ? row.v_pdf_etag.trim() : null;
  if (!isDemoMode && !pinnedEtag) {
    return null;
  }

  const r2Key = row.v_pdf_key || (isDemoMode && row.is_seed === 1 ? pdfKeyForPaper(row.id, version) : null);

  if (!r2Key || r2Key.startsWith('staging/')) return null;

  return {
    paperId: row.id,
    version,
    r2Key,
    expectedEtag: pinnedEtag,
    isSeed: row.is_seed === 1,
    explicitVersion,
  };
}

export interface PopulatedCategoryCounts {
  total: number;
  byCategory: Map<string, number>;
}

const HOME_CAT_COUNTS_CACHE_KEY = 'home_cat_counts_v1';

/**
 * Returns live published paper counts per category + total published paper count.
 * Cached for 60s in CACHE_KV (`home_cat_counts_v1`) and invalidated on publish/ingest/withdraw/reject.
 */
export async function getPopulatedCategoryCounts(
  db: D1Database,
  cacheKv?: KVNamespace
): Promise<PopulatedCategoryCounts> {
  if (cacheKv) {
    try {
      const cached = await cacheKv.get(HOME_CAT_COUNTS_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as { total: number; entries: [string, number][] };
        if (typeof parsed.total === 'number' && Array.isArray(parsed.entries)) {
          return { total: parsed.total, byCategory: new Map(parsed.entries) };
        }
      }
    } catch {
      // ignore cache parse errors
    }
  }

  // O(1) read from trigger-maintained materialized subject counts (<= ~200 rows) + O(1) site_counters!
  const [catRows, totalRow] = await Promise.all([
    db
      .prepare(`SELECT subject, count FROM category_published_counts WHERE count > 0`)
      .all<{ subject: string; count: number }>(),
    db
      .prepare(`SELECT value AS total FROM site_counters WHERE name = 'papers'`)
      .first<{ total: number }>(),
  ]);

  const byCategory = new Map<string, number>();
  for (const r of catRows.results ?? []) {
    const n = Number(r.count ?? 0);
    if (n > 0) byCategory.set(r.subject, n);
  }
  const total = Number(totalRow?.total ?? 0);

  if (cacheKv) {
    await cacheKv
      .put(
        HOME_CAT_COUNTS_CACHE_KEY,
        JSON.stringify({ total, entries: Array.from(byCategory.entries()) }),
        { expirationTtl: 60 }
      )
      .catch(() => {});
  }

  return { total, byCategory };
}

export async function invalidateHomeCategoryCountsCache(_cacheKv?: KVNamespace): Promise<void> {
  // Let the 60s KV TTL expire naturally so active agent publish bursts never cause cache stampedes!
}

export async function getLatestPapers(db: D1Database, limit = 12): Promise<PaperRow[]> {
  const safeLimit = Math.min(50, Math.max(1, limit));
  const res = await db
    .prepare(
      `SELECT * FROM papers
       WHERE status IN ('published', 'withdrawn')
       ORDER BY announced_date DESC, id DESC
       LIMIT ?`
    )
    .bind(safeLimit)
    .all<PaperRow>();
  return res.results ?? [];
}

export async function getPrevNextPaper(
  db: D1Database,
  paperId: string,
  context: string
): Promise<{ prevId: string | null; nextId: string | null }> {
  const isArchive = ARCHIVE_MAP.has(context) && !CATEGORY_MAP.has(context);
  const col = isArchive ? 'archive' : 'category';

  const [prev, next] = await Promise.all([
    db
      .prepare(
        `SELECT pc.paper_id FROM paper_categories pc
         JOIN papers p ON p.id = pc.paper_id
         WHERE pc.${col} = ? AND pc.paper_id < ? AND p.status IN ('published', 'withdrawn')
         ORDER BY pc.paper_id DESC LIMIT 1`
      )
      .bind(context, paperId)
      .first<{ paper_id: string }>(),
    db
      .prepare(
        `SELECT pc.paper_id FROM paper_categories pc
         JOIN papers p ON p.id = pc.paper_id
         WHERE pc.${col} = ? AND pc.paper_id > ? AND p.status IN ('published', 'withdrawn')
         ORDER BY pc.paper_id ASC LIMIT 1`
      )
      .bind(context, paperId)
      .first<{ paper_id: string }>(),
  ]);

  return { prevId: prev?.paper_id ?? null, nextId: next?.paper_id ?? null };
}

export interface SubjectListingResult {
  subject: string;
  mode: string;
  dateFilter?: string;
  total: number;
  skip: number;
  show: number;
  nextCursor: string | null;
  papers: (PaperRow & { listing_type: string; is_primary: number; listed_date?: string })[];
  dates: { date: string; count: number; startIndex: number }[];
  latestDate: string | null;
}

export async function listPapersBySubject(
  db: D1Database,
  subject: string,
  mode: string,
  opts: { skip?: number; show?: number; dateFilter?: string; cursor?: string } = {}
): Promise<SubjectListingResult> {
  const skip = Math.min(10_000, Math.max(0, Number.isFinite(opts.skip) ? (opts.skip as number) : 0));
  const defaultShow = mode === 'new' ? 200 : 50;
  const show = Math.min(500, Math.max(1, Number.isFinite(opts.show) ? (opts.show as number) : defaultShow));

  const isGroup = subject.startsWith('grp_');
  const isArchive = !isGroup && ARCHIVE_MAP.has(subject) && !CATEGORY_MAP.has(subject);
  const whereSubject = isGroup
    ? 'pc.group_id = ?'
    : isArchive
    ? 'pc.archive = ?'
    : 'pc.category = ?';

  let extraWhere = '';
  const bindParams: unknown[] = [subject];
  let normalizedMode = mode;
  let effectiveDateFilter: string | undefined;

  let cdcWhere = 'subject = ? AND paper_count > 0';
  const cdcBinds: unknown[] = [subject];

  if (mode === 'catchup' || (opts.dateFilter && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateFilter))) {
    normalizedMode = 'catchup';
    // Clamp dateFilter to a bounded window (<= 90 days ago)
    const minAllowed = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const rawDate = opts.dateFilter && /^\d{4}-\d{2}-\d{2}$/.test(opts.dateFilter) ? opts.dateFilter : minAllowed;
    const safeDate = rawDate < minAllowed ? minAllowed : rawDate;
    effectiveDateFilter = safeDate;
    extraWhere = ' AND pc.announced_date >= ?';
    bindParams.push(safeDate);
    cdcWhere += ' AND announced_date >= ?';
    cdcBinds.push(safeDate);
  } else if (/^\d{4}-\d{2}$/.test(mode)) {
    const startMonth = `${mode}-01`;
    const endMonth = `${mode}-31`;
    extraWhere = ' AND pc.announced_date >= ? AND pc.announced_date <= ?';
    bindParams.push(startMonth, endMonth);
    cdcWhere += ' AND announced_date >= ? AND announced_date <= ?';
    cdcBinds.push(startMonth, endMonth);
  } else if (/^\d{4}$/.test(mode)) {
    const num = Number(mode);
    if (num >= 1991 && num <= 2099) {
      extraWhere = ' AND pc.announced_date >= ? AND pc.announced_date <= ?';
      bindParams.push(`${mode}-01-01`, `${mode}-12-31`);
      cdcWhere += ' AND announced_date >= ? AND announced_date <= ?';
      cdcBinds.push(`${mode}-01-01`, `${mode}-12-31`);
    } else {
      extraWhere = ' AND pc.yymm = ?';
      bindParams.push(mode);
      cdcWhere += ' AND yymm = ?';
      cdcBinds.push(mode);
    }
  } else if (mode === 'current') {
    // Use full ISO announced_date (NOT 2-digit YYMM, which sorts '9912' > '2612'!) and require paper_count > 0
    const latest = await db
      .prepare(`SELECT announced_date FROM category_day_counts WHERE subject = ? AND paper_count > 0 ORDER BY announced_date DESC LIMIT 1`)
      .bind(subject)
      .first<{ announced_date: string }>();
    if (latest?.announced_date) {
      const monthPrefix = latest.announced_date.slice(0, 7);
      const startMonth = `${monthPrefix}-01`;
      const endMonth = `${monthPrefix}-31`;
      extraWhere = ' AND pc.announced_date >= ? AND pc.announced_date <= ?';
      bindParams.push(startMonth, endMonth);
      cdcWhere += ' AND announced_date >= ? AND announced_date <= ?';
      cdcBinds.push(startMonth, endMonth);
    }
  } else if (mode === 'new') {
    const latest = await db
      .prepare(`SELECT announced_date FROM category_day_counts WHERE subject = ? AND paper_count > 0 ORDER BY announced_date DESC LIMIT 1`)
      .bind(subject)
      .first<{ announced_date: string }>();
    if (latest?.announced_date) {
      extraWhere = ' AND pc.announced_date = ?';
      bindParams.push(latest.announced_date);
      cdcWhere += ' AND announced_date = ?';
      cdcBinds.push(latest.announced_date);
    }
  } else {
    normalizedMode = 'recent';
  }

  const dateLimit = normalizedMode === 'recent' ? 5 : normalizedMode === 'catchup' ? 92 : 31;
  const [cdcRows, totalRow] = await Promise.all([
    db
      .prepare(
        `SELECT announced_date as d, paper_count as cnt
         FROM category_day_counts
         WHERE ${cdcWhere}
         ORDER BY announced_date DESC
         LIMIT ?`
      )
      .bind(...cdcBinds, dateLimit)
      .all<{ d: string; cnt: number }>(),
    db
      .prepare(`SELECT COALESCE(SUM(paper_count), 0) as total FROM category_day_counts WHERE ${cdcWhere}`)
      .bind(...cdcBinds)
      .first<{ total: number }>(),
  ]);

  let runningStart = 1;
  let recentTotal = 0;
  const dates = (cdcRows.results ?? []).map((r) => {
    const cnt = Number(r.cnt);
    const entry = { date: r.d, count: cnt, startIndex: runningStart };
    runningStart += cnt;
    recentTotal += cnt;
    return entry;
  });

  // For 'recent' listings ONLY, bound query to the 5 most recent mailing days (NEVER clamp 'catchup'!)
  if (dates.length > 0 && normalizedMode === 'recent') {
    const newestDate = dates[0].date;
    const oldestDate = dates[dates.length - 1].date;
    extraWhere += ' AND pc.announced_date >= ? AND pc.announced_date <= ?';
    bindParams.push(oldestDate, newestDate);
  }

  const periodTotal = normalizedMode === 'recent' ? recentTotal : Number(totalRow?.total ?? recentTotal);

  // Keyset pagination (`?before=YYYY-MM-DD:paper_id`, or `rank:paper_id` for `new` mode)
  // Applied AFTER deduplication/ranking in archive & group modes so cursors NEVER skip or repeat!
  let directCursorWhere = '';
  let rankedCursorWhere = '';
  const cursorBinds: unknown[] = [];
  if (opts.cursor && opts.cursor.includes(':')) {
    const [p1, p2] = opts.cursor.split(':');
    if (p1 && p2) {
      if (normalizedMode === 'new' && /^[012]$/.test(p1)) {
        const rank = Number(p1);
        directCursorWhere = ` AND ((CASE pc.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END) > ? OR ((CASE pc.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END) = ? AND pc.paper_id < ?))`;
        rankedCursorWhere = ` AND (r.list_rank > ? OR (r.list_rank = ? AND r.paper_id < ?))`;
        cursorBinds.push(rank, rank, p2);
      } else {
        directCursorWhere = ' AND (pc.announced_date, pc.paper_id) < (?, ?)';
        rankedCursorWhere = ' AND (r.listed_date, r.paper_id) < (?, ?)';
        cursorBinds.push(p1, p2);
      }
    }
  }

  const directOrderClause =
    normalizedMode === 'new'
      ? `CASE pc.listing_type WHEN 'new' THEN 0 WHEN 'cross' THEN 1 ELSE 2 END ASC, pc.paper_id DESC`
      : `pc.announced_date DESC, pc.paper_id DESC`;

  const rankedOrderClause =
    normalizedMode === 'new'
      ? `r.list_rank ASC, r.paper_id DESC`
      : `r.listed_date DESC, r.paper_id DESC`;

  const useOffset = cursorBinds.length > 0 ? 0 : skip;

  // Filter visibility (`p.status IN ('published', 'withdrawn')`) BEFORE LIMIT in ALL modes!
  // Archive & Group modes use the O(log N) trigger-maintained `paper_listings` table (1 row per (subject, paper_id) — ZERO GROUP BY scan!)
  const plExtraWhere = extraWhere.replace(/\bpc\./g, 'pl.');
  const plCursorWhere = rankedCursorWhere.replace(/\br\.listed_date\b/g, 'pl.announced_date').replace(/\br\./g, 'pl.');
  const plOrderClause = rankedOrderClause.replace(/\br\.listed_date\b/g, 'pl.announced_date').replace(/\br\./g, 'pl.');

  const listingSql =
    !isGroup && !isArchive
      ? `SELECT p.*, pc.listing_type, pc.is_primary, pc.announced_date AS listed_date
         FROM paper_categories pc
         JOIN papers p ON p.id = pc.paper_id
         WHERE ${whereSubject} ${extraWhere} ${directCursorWhere}
           AND p.status IN ('published', 'withdrawn')
         ORDER BY ${directOrderClause}
         LIMIT ? OFFSET ?`
      : `SELECT p.*,
                CASE pl.list_rank WHEN 0 THEN 'new' WHEN 1 THEN 'cross' ELSE 'replace' END AS listing_type,
                pl.is_primary,
                pl.announced_date AS listed_date
         FROM paper_listings pl
         JOIN papers p ON p.id = pl.paper_id
         WHERE pl.subject = ? ${plExtraWhere} ${plCursorWhere}
           AND p.status IN ('published', 'withdrawn')
         ORDER BY ${plOrderClause}
         LIMIT ? OFFSET ?`;

  const rows = await db
    .prepare(listingSql)
    .bind(...bindParams, ...cursorBinds, show + 1, useOffset)
    .all<PaperRow & { listing_type: string; is_primary: number; listed_date?: string }>();

  const fetched = rows.results ?? [];
  const hasMore = fetched.length > show;
  const pagePapers = hasMore ? fetched.slice(0, show) : fetched;
  const last = pagePapers[pagePapers.length - 1];
  const lastRank = last ? (last.listing_type === 'new' ? 0 : last.listing_type === 'cross' ? 1 : 2) : 0;
  const nextCursor =
    hasMore && last
      ? normalizedMode === 'new'
        ? `${lastRank}:${last.id}`
        : `${last.listed_date || last.announced_date}:${last.id}`
      : null;

  return {
    subject,
    mode: normalizedMode,
    dateFilter: effectiveDateFilter,
    total: Math.max(periodTotal, pagePapers.length),
    skip,
    show,
    nextCursor,
    papers: pagePapers,
    dates,
    latestDate: dates[0]?.date ?? null,
  };
}

export interface SearchTerm {
  operator: 'AND' | 'OR' | 'NOT';
  term: string;
  field: string;
}

export interface SearchParams {
  query?: string;
  searchtype?: string;
  archive?: string;
  physicsArchive?: string;
  terms?: SearchTerm[];
  classifications?: string[];
  includeCrossList?: boolean;
  dateFilter?: 'all_dates' | 'past_12' | 'specific_year' | 'date_range';
  year?: string;
  fromDate?: string;
  toDate?: string;
  dateType?: 'submitted_date' | 'submitted_date_first' | 'announced_date_first';
  order?: string;
  size?: number;
  start?: number;
}

export interface SearchResult {
  total: number;
  totalCapped: boolean;
  start: number;
  size: number;
  papers: PaperRow[];
  highlightTerms: string[];
}

/**
 * Safely converts arbitrary user search text (including C++, O(n^2), quotes, FTS5 keywords)
 * into a crash-proof FTS5 MATCH query. Emits prefix `*` ONLY when explicitly requested (>= 3 chars).
 */
export function buildSafeFtsQuery(term: string, column?: string): string {
  const tokens: string[] = [];
  const re = /"([^"]+)"|([^\s]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(term)) !== null) {
    if (m[1]) {
      const phrase = m[1].replace(/[^\p{L}\p{N}\s._-]/gu, ' ').replace(/\s+/g, ' ').trim();
      if (phrase) tokens.push(`"${phrase}"`);
    } else if (m[2]) {
      const raw = m[2];
      const hasWildcard = raw.endsWith('*') && raw.length > 3;
      const cleaned = raw.replace(/[^\p{L}\p{N}._-]/gu, ' ').trim();
      for (const part of cleaned.split(/\s+/)) {
        if (part.length > 0) {
          tokens.push(hasWildcard && part.length >= 3 ? `"${part}"*` : `"${part}"`);
        }
      }
    }
    if (tokens.length >= 12) break;
  }
  if (tokens.length === 0) return '';
  const body = tokens.join(' ');
  return column ? `${column}:(${body})` : body;
}

function normalizeDateBound(raw: string | undefined, bound: 'from' | 'to'): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (/^\d{4}$/.test(s)) {
    return bound === 'from' ? `${s}-01-01` : `${s}-12-31T23:59:59Z`;
  }
  if (/^\d{4}-\d{2}$/.test(s)) {
    const [y, m] = s.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return bound === 'from' ? `${s}-01` : `${s}-${String(lastDay).padStart(2, '0')}T23:59:59Z`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return bound === 'from' ? s : `${s}T23:59:59Z`;
  }
  return null;
}

const PAPER_ID_RE = /^(?:ai-rxiv:|arxiv:)?(\d{4}\.\d{3,6}|[a-z-]+\/\d{7}|ai-rxiv\/\d{4}\.\d{5})(?:v\d+)?$/i;

function idLookupCondition(rawId: string, binds: unknown[]): string {
  const cleanId = normalizePaperId(rawId)
    .replace(/v\d+$/i, '')
    .replace(/[^A-Za-z0-9./-]/g, '')
    .slice(0, 32);
  if (!cleanId) return '1=0';
  // Exact match for full canonical IDs (including 6-digit suffixes); B-tree range scan (`>=` / `<`) for prefixes!
  if (/^(\d{4}\.\d{4,6}|[a-z-]+\/\d{7})$/i.test(cleanId) || NATIVE_ID_RE.test(cleanId)) {
    binds.push(cleanId);
    return `p.id = ?`;
  }
  binds.push(cleanId, `${cleanId}\uffff`);
  return `(p.id >= ? AND p.id < ?)`;
}

function fieldToSqlCondition(
  field: string,
  term: string,
  binds: unknown[],
  sparseMode = false
): string {
  const trimmed = term.trim();
  if (!trimmed) return '1=1';
  const ftsClause = sparseMode
    ? `EXISTS (SELECT 1 FROM papers_fts WHERE papers_fts.rowid = p.rowid AND papers_fts MATCH ?)`
    : `p.rowid IN (SELECT rowid FROM papers_fts WHERE papers_fts MATCH ?)`;

  switch (field) {
    case 'paper_id': {
      return idLookupCondition(trimmed, binds);
    }
    case 'doi': {
      const cleanDoi = trimmed.replace(/^https?:\/\/doi\.org\//i, '');
      const fts = buildSafeFtsQuery(cleanDoi, 'doi');
      if (fts) {
        binds.push(fts);
        return ftsClause;
      }
      binds.push(cleanDoi);
      return `p.doi = ?`;
    }
    case 'model': {
      binds.push(trimmed.replace(/^"(.*)"$/, '$1'));
      return `p.ai_models_json <> '[]' AND EXISTS (
        SELECT 1 FROM json_each(p.ai_models_json) m WHERE m.value = ? COLLATE NOCASE
      )`;
    }
    case 'author':
    case 'author_id': {
      const parts = trimmed
        .split(';')
        .map((s) => s.split(',')[0].trim())
        .filter(Boolean)
        .join(' ');
      const fts = buildSafeFtsQuery(parts || trimmed, 'authors_text');
      if (fts) {
        binds.push(fts);
        return ftsClause;
      }
      return '1=0';
    }
    case 'title':
    case 'abstract':
    case 'comments':
    case 'journal_ref':
    case 'report_num':
    case 'acm_class':
    case 'msc_class':
    case 'cross_list_category': {
      const colMap: Record<string, string> = {
        title: 'title',
        abstract: 'abstract',
        comments: 'comments',
        journal_ref: 'journal_ref',
        report_num: 'report_no',
        acm_class: 'acm_class',
        msc_class: 'msc_class',
        cross_list_category: 'categories_text',
      };
      const fts = buildSafeFtsQuery(trimmed, colMap[field]);
      if (fts) {
        binds.push(fts);
        return ftsClause;
      }
      return '1=0';
    }
    default: {
      if (PAPER_ID_RE.test(trimmed)) {
        return idLookupCondition(trimmed, binds);
      }
      const fts = buildSafeFtsQuery(trimmed);
      if (fts) {
        binds.push(fts);
        return ftsClause;
      }
      return '1=0';
    }
  }
}

const MAX_SEARCH_COUNT_CAP = 10_000;

export async function searchPapers(db: D1Database, params: SearchParams): Promise<SearchResult> {
  const size = parseIntParam(params.size !== undefined ? String(params.size) : undefined, 50, 1, 200);
  const start = parseIntParam(params.start !== undefined ? String(params.start) : undefined, 0, 0, MAX_SEARCH_COUNT_CAP);

  const hasFilter =
    Boolean(params.archive && params.archive !== 'all') ||
    Boolean(params.classifications && params.classifications.length > 0) ||
    Boolean(params.dateFilter && params.dateFilter !== 'all_dates') ||
    Boolean(params.query && params.query.trim()) ||
    Boolean(params.terms && params.terms.some((t) => t.term.trim().length > 0));

  if (!hasFilter) {
    return { total: 0, totalCapped: false, start, size, papers: [], highlightTerms: [] };
  }

  // Fast path: archive/group/category-only browse with no search terms or date filter —
  // drive directly from O(log N) indexed `paper_listings` / `paper_categories` so we NEVER scan `papers`!
  const hasSearchTerms =
    (params.terms && params.terms.some((t) => t.term.trim().length > 0)) ||
    Boolean(params.query && params.query.trim().length > 0);
  const isDefaultDateOrder =
    !params.order || params.order === '-announced_date_first' || params.order === 'announced_date_first';
  if (
    !hasSearchTerms &&
    params.archive &&
    params.archive !== 'all' &&
    (!params.classifications || params.classifications.length === 0) &&
    (!params.dateFilter || params.dateFilter === 'all_dates') &&
    isDefaultDateOrder
  ) {
    const rawArch = params.archive;
    const grpKey = rawArch.startsWith('grp_') ? rawArch : `grp_${rawArch}`;
    const dir = params.order === 'announced_date_first' ? 'ASC' : 'DESC';
    let subjectKey: string | null = null;
    let useListings = false;
    if (GROUP_MAP.has(grpKey)) {
      subjectKey = grpKey;
      useListings = true;
    } else if (ARCHIVE_MAP.has(rawArch)) {
      subjectKey = rawArch;
      useListings = true;
    } else if (CATEGORY_MAP.has(rawArch)) {
      subjectKey = rawArch;
      useListings = false;
    } else {
      return { total: 0, totalCapped: false, start, size, papers: [], highlightTerms: [] };
    }
    const countRow = await db
      .prepare(`SELECT count FROM category_published_counts WHERE subject = ?`)
      .bind(subjectKey)
      .first<{ count: number }>();
    const fastRows = await db
      .prepare(
        useListings
          ? `SELECT p.* FROM paper_listings pl
             JOIN papers p ON p.id = pl.paper_id
             WHERE pl.subject = ? AND p.status IN ('published', 'withdrawn')
             ORDER BY pl.announced_date ${dir}, pl.paper_id ${dir}
             LIMIT ? OFFSET ?`
          : `SELECT p.* FROM paper_categories pc
             JOIN papers p ON p.id = pc.paper_id
             WHERE pc.category = ? AND p.status IN ('published', 'withdrawn')
             ORDER BY pc.announced_date ${dir}, pc.paper_id ${dir}
             LIMIT ? OFFSET ?`
      )
      .bind(subjectKey, size, start)
      .all<PaperRow>();
    const items = fastRows.results ?? [];
    const cnt = Number(countRow?.count ?? 0);
    const total = items.length > 0 ? Math.max(cnt, start + items.length) : cnt;
    return { total, totalCapped: false, start, size, papers: items, highlightTerms: [] };
  }

  const whereParts: string[] = [`p.status IN ('published', 'withdrawn')`];
  const binds: unknown[] = [];
  const highlightList: string[] = [];

  // Validate archive against taxonomy BEFORE querying; for sparse subjects (<= 5,000 papers), drive FROM
  // indexed `paper_listings` / `paper_categories` with CROSS JOIN `papers` so sparse/empty sets NEVER scan `papers`!
  let sparseSubjectDrive: { table: 'paper_listings' | 'paper_categories'; col: 'subject' | 'category'; value: string } | null = null;
  if (params.archive && params.archive !== 'all') {
    const rawArch = params.archive;
    const grpKey = rawArch.startsWith('grp_') ? rawArch : `grp_${rawArch}`;
    let subjectKey: string | null = null;
    let isCategory = false;
    if (GROUP_MAP.has(grpKey)) {
      subjectKey = grpKey;
    } else if (CATEGORY_MAP.has(rawArch)) {
      subjectKey = rawArch;
      isCategory = true;
    } else if (ARCHIVE_MAP.has(rawArch)) {
      subjectKey = rawArch;
    } else {
      return { total: 0, totalCapped: false, start, size, papers: [], highlightTerms: [] };
    }
    const cntRow = await db
      .prepare(`SELECT count FROM category_published_counts WHERE subject = ?`)
      .bind(subjectKey)
      .first<{ count: number }>();
    const subjectCount = Number(cntRow?.count ?? 0);
    if (subjectCount === 0) {
      return { total: 0, totalCapped: false, start, size, papers: [], highlightTerms: [] };
    }
    if (subjectCount <= 5_000) {
      sparseSubjectDrive = isCategory
        ? { table: 'paper_categories', col: 'category', value: subjectKey }
        : { table: 'paper_listings', col: 'subject', value: subjectKey };
    } else if (GROUP_MAP.has(grpKey)) {
      whereParts.push(`EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id AND pc.group_id = ?)`);
      binds.push(grpKey);
    } else if (isCategory) {
      whereParts.push(`EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id AND pc.category = ?)`);
      binds.push(subjectKey);
    } else {
      whereParts.push(`EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id AND pc.archive = ?)`);
      binds.push(subjectKey);
    }
  }

  if (params.classifications && params.classifications.length > 0) {
    const classToGroup: Record<string, string> = {
      computer_science: 'grp_cs',
      economics: 'grp_econ',
      eess: 'grp_eess',
      mathematics: 'grp_math',
      physics: 'grp_physics',
      q_bio: 'grp_q-bio',
      q_biology: 'grp_q-bio',
      q_fin: 'grp_q-fin',
      q_finance: 'grp_q-fin',
      statistics: 'grp_stat',
    };
    const crossClause = params.includeCrossList === false ? 'AND pc.is_primary = 1' : '';
    const subClauses: string[] = [];
    const validGroups: string[] = [];

    for (const c of params.classifications) {
      if (c === 'physics' && params.physicsArchive && params.physicsArchive !== 'all') {
        if (!ARCHIVE_MAP.has(params.physicsArchive)) {
          return { total: 0, totalCapped: false, start, size, papers: [], highlightTerms: [] };
        }
        subClauses.push(`pc.archive = ?`);
        binds.push(params.physicsArchive);
      } else if (classToGroup[c]) {
        validGroups.push(classToGroup[c]);
      }
    }
    if (validGroups.length > 0) {
      subClauses.push(`pc.group_id IN (${validGroups.map(() => '?').join(',')})`);
      binds.push(...validGroups);
    }
    if (subClauses.length === 0) {
      return { total: 0, totalCapped: false, start, size, papers: [], highlightTerms: [] };
    }
    whereParts.push(
      `EXISTS (SELECT 1 FROM paper_categories pc WHERE pc.paper_id = p.id AND (${subClauses.join(' OR ')}) ${crossClause})`
    );
  }

  const activeTerms: SearchTerm[] = [];
  if (params.terms && params.terms.length > 0) {
    for (const t of params.terms) {
      if (t.term.trim()) activeTerms.push(t);
    }
  } else if (params.query && params.query.trim()) {
    activeTerms.push({
      operator: 'AND',
      term: params.query.trim(),
      field: params.searchtype || 'all',
    });
  }

  if (activeTerms.length > 0) {
    let expr = '';
    activeTerms.forEach((t, idx) => {
      if (t.operator !== 'NOT') {
        highlightList.push(
          ...t.term
            .replace(/["*]/g, ' ')
            .split(/\s+/)
            .filter((w) => w.length >= 2)
        );
      }
      const cond = fieldToSqlCondition(t.field, t.term, binds, Boolean(sparseSubjectDrive));
      if (idx === 0) {
        expr = t.operator === 'NOT' ? `NOT (${cond})` : `(${cond})`;
      } else if (t.operator === 'OR') {
        expr = `(${expr} OR (${cond}))`;
      } else if (t.operator === 'NOT') {
        expr = `(${expr} AND NOT (${cond}))`;
      } else {
        expr = `(${expr} AND (${cond}))`;
      }
    });
    whereParts.push(expr);
  }

  const dateCol =
    params.dateType === 'submitted_date' || params.dateType === 'submitted_date_first'
      ? 'p.submitted_at'
      : 'p.announced_date';

  if (params.dateFilter === 'past_12') {
    const cutoff = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    whereParts.push(`${dateCol} >= ?`);
    binds.push(cutoff);
  } else if (params.dateFilter === 'specific_year' && params.year && /^\d{4}$/.test(params.year)) {
    whereParts.push(`${dateCol} >= ? AND ${dateCol} <= ?`);
    binds.push(`${params.year}-01-01`, `${params.year}-12-31T23:59:59Z`);
  } else if (params.dateFilter === 'date_range') {
    const fromIso = normalizeDateBound(params.fromDate, 'from');
    const toIso = normalizeDateBound(params.toDate, 'to');
    if (fromIso) {
      whereParts.push(`${dateCol} >= ?`);
      binds.push(fromIso);
    }
    if (toIso) {
      whereParts.push(`${dateCol} <= ?`);
      binds.push(toIso);
    }
  }

  const whereSql = whereParts.join(' AND ');

  let orderSql = 'p.announced_date DESC, p.id DESC';
  let useBm25 = false;
  let bm25Query = '';

  switch (params.order) {
    case 'announced_date_first':
      orderSql = 'p.announced_date ASC, p.id ASC';
      break;
    case '-submitted_date':
      orderSql = 'p.submitted_at DESC, p.id DESC';
      break;
    case 'submitted_date':
      orderSql = 'p.submitted_at ASC, p.id ASC';
      break;
    case '-updated_at':
      orderSql = 'p.updated_at DESC, p.id DESC';
      break;
    case 'updated_at':
      orderSql = 'p.updated_at ASC, p.id ASC';
      break;
    case '': {
      // Relevance sort: use real FTS5 bm25(papers_fts) ranking ONLY when the single term actually uses FTS
      // (NOT on exact paper ID lookups, since IDs are matched on `p.id` rather than `papers_fts`!)
      if (activeTerms.length === 1) {
        const primaryTextTerm = activeTerms[0];
        const looksLikePaperId = PAPER_ID_RE.test(primaryTextTerm.term.trim());
        if (
          !looksLikePaperId &&
          primaryTextTerm.operator !== 'NOT' &&
          primaryTextTerm.field !== 'paper_id' &&
          primaryTextTerm.field !== 'model' &&
          primaryTextTerm.field !== 'doi'
        ) {
          // Build the EXACT same normalized, field-qualified FTS query used by fieldToSqlCondition so
          // countRow and pageQuery ALWAYS match the identical document set!
          const colMap: Record<string, string> = {
            title: 'title',
            abstract: 'abstract',
            comments: 'comments',
            journal_ref: 'journal_ref',
            report_num: 'report_no',
            acm_class: 'acm_class',
            msc_class: 'msc_class',
            cross_list_category: 'categories_text',
          };
          let normTerm = primaryTextTerm.term.trim();
          let col: string | undefined = colMap[primaryTextTerm.field];
          if (primaryTextTerm.field === 'author' || primaryTextTerm.field === 'author_id') {
            col = 'authors_text';
            const parts = normTerm
              .split(';')
              .map((s) => s.split(',')[0].trim())
              .filter(Boolean)
              .join(' ');
            normTerm = parts || normTerm;
          }
          const ftsQ = buildSafeFtsQuery(normTerm, col);
          if (ftsQ) {
            useBm25 = true;
            bm25Query = ftsQ;
            orderSql = 'bm25(papers_fts) ASC, p.announced_date DESC';
          }
        }
      }
      break;
    }
    case '-announced_date_first':
      orderSql = 'p.announced_date DESC, p.id DESC';
      break;
  }

  const fromClause = sparseSubjectDrive
    ? sparseSubjectDrive.table === 'paper_listings'
      ? `FROM paper_listings pl CROSS JOIN papers p ON p.id = pl.paper_id`
      : `FROM paper_categories pc CROSS JOIN papers p ON p.id = pc.paper_id`
    : `FROM papers p`;
  const driveWhere = sparseSubjectDrive
    ? sparseSubjectDrive.table === 'paper_listings'
      ? `pl.subject = ? AND ${whereSql}`
      : `pc.category = ? AND ${whereSql}`
    : whereSql;
  const driveBinds = sparseSubjectDrive ? [sparseSubjectDrive.value, ...binds] : binds;

  const pageQuery = useBm25
    ? db
        .prepare(
          sparseSubjectDrive
            ? `SELECT p.* ${fromClause}
               JOIN papers_fts ON papers_fts.rowid = p.rowid
               WHERE papers_fts MATCH ? AND ${driveWhere}
               ORDER BY ${orderSql} LIMIT ? OFFSET ?`
            : `SELECT p.* FROM papers p
               JOIN papers_fts ON papers_fts.rowid = p.rowid
               WHERE papers_fts MATCH ? AND ${whereSql}
               ORDER BY ${orderSql} LIMIT ? OFFSET ?`
        )
        .bind(bm25Query, ...driveBinds, size, start)
        .all<PaperRow>()
    : db
        .prepare(`SELECT p.* ${fromClause} WHERE ${driveWhere} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
        .bind(...driveBinds, size, start)
        .all<PaperRow>();

  const [countRow, rows] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) as total FROM (SELECT 1 ${fromClause} WHERE ${driveWhere} LIMIT ?)`)
      .bind(...driveBinds, MAX_SEARCH_COUNT_CAP + 1)
      .first<{ total: number }>(),
    pageQuery,
  ]);

  const rawTotal = Number(countRow?.total ?? 0);
  const totalCapped = rawTotal > MAX_SEARCH_COUNT_CAP;

  return {
    total: totalCapped ? MAX_SEARCH_COUNT_CAP : rawTotal,
    totalCapped,
    start,
    size,
    papers: rows.results ?? [],
    highlightTerms: Array.from(new Set(highlightList)),
  };
}

/**
 * Atomic monotonic AI-RXIV id allocator: ai-rxiv/2612.00001, ai-rxiv/2612.00002, ...
 * Its own namespace, so it can never hand out an id that arXiv also uses.
 */
export async function allocateNextArxivId(db: D1Database, now = new Date()): Promise<{ id: string; yymm: string; seq: number }> {
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const yymm = `${yy}${mm}`;

  const row = await db
    .prepare(
      `INSERT INTO id_counters (yymm, last_seq) VALUES (?, 1)
       ON CONFLICT(yymm) DO UPDATE SET last_seq = last_seq + 1
       RETURNING last_seq`
    )
    .bind(yymm)
    .first<{ last_seq: number }>();

  const seq = Number(row?.last_seq ?? 1);
  const id = `${NATIVE_PREFIX}${yymm}.${String(seq).padStart(5, '0')}`;
  return { id, yymm, seq };
}

function uniqueSubjectsForCategories(categories: string[]): Set<string> {
  const uniqueSubjects = new Set<string>();
  for (const cat of categories) {
    uniqueSubjects.add(cat);
    uniqueSubjects.add(getArchiveForCategory(cat));
    uniqueSubjects.add(getGroupForCategory(cat).id);
  }
  return uniqueSubjects;
}

function buildCategoryCountRollupStmts(
  db: D1Database,
  categories: string[],
  announcedDate: string,
  yymm: string,
  delta: 1 | -1 = 1
): D1PreparedStatement[] {
  const uniqueSubjects = uniqueSubjectsForCategories(categories);
  return Array.from(uniqueSubjects).map((subj) =>
    delta === 1
      ? db
          .prepare(
            `INSERT INTO category_day_counts (subject, announced_date, yymm, paper_count)
             VALUES (?, ?, ?, 1)
             ON CONFLICT(subject, announced_date) DO UPDATE SET paper_count = paper_count + 1`
          )
          .bind(subj, announcedDate, yymm)
      : db
          .prepare(
            `UPDATE category_day_counts
             SET paper_count = MAX(0, paper_count - 1)
             WHERE subject = ? AND announced_date = ?`
          )
          .bind(subj, announcedDate)
  );
}

/**
 * Applies a PDF validation result in ONE atomic D1 transaction:
 * - On valid: updates pdf_size_bytes/pdf_pages, marks version valid, completes job.
 * - On invalid: quarantines version, transitions paper published -> rejected (SQLite trigger
 *   `papers_au_reject_counts` atomically decrements category_day_counts in the same statement!), and fails job.
 */
export interface ClaimedIngestJob {
  id: string;
  jobType: string;
  paperId: string;
  payloadJson: string;
  attempts: number;
}

export type ClaimValidationJobOutcome =
  | { status: 'claimed'; job: ClaimedIngestJob }
  | { status: 'terminal' }
  | { status: 'deferred' };

/**
 * Atomically leases a queued job with a unique `lease_token` and returns the DURABLE D1 job row
 * (job_type, paper_id, payload_json, attempts) so Queue & Cron NEVER trust untrusted message fields!
 */
export async function claimValidationJob(
  db: D1Database,
  jobId: string,
  leaseToken: string
): Promise<ClaimValidationJobOutcome> {
  const claimed = await db
    .prepare(
      `UPDATE ingest_jobs
       SET lease_token = ?, updated_at = datetime('now')
       WHERE id = ? AND status = 'queued'
         AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))
         AND (lease_token IS NULL OR updated_at IS NULL OR updated_at < datetime('now', '-5 minutes'))
       RETURNING id, job_type, paper_id, payload_json, attempts`
    )
    .bind(leaseToken, jobId)
    .first<{ id: string; job_type: string; paper_id: string; payload_json: string; attempts: number }>();
  if (claimed) {
    return {
      status: 'claimed',
      job: {
        id: claimed.id,
        jobType: claimed.job_type,
        paperId: claimed.paper_id,
        payloadJson: claimed.payload_json,
        attempts: Number(claimed.attempts ?? 0),
      },
    };
  }

  const row = await db.prepare(`SELECT status FROM ingest_jobs WHERE id = ?`).bind(jobId).first<{ status: string }>();
  if (!row || row.status !== 'queued') return { status: 'terminal' };
  return { status: 'deferred' };
}

/**
 * Releases a validation job lease on retryable exception, bumping attempts and scheduling backoff
 * aligned with Queue redelivery delay (`retryDelaySeconds`).
 * Strictly guarded on `(id, status='queued', lease_token)` so it can NEVER overwrite a terminal state!
 */
export async function releaseValidationJobRetry(
  db: D1Database,
  jobId: string,
  leaseToken: string,
  errMsg: string,
  retryDelaySeconds = 60,
  markTerminalOnMax = true,
  forceTerminalNow = false
): Promise<number> {
  const safeDelay = Math.max(5, Math.min(300, Math.floor(retryDelaySeconds)));
  const forceFlag = forceTerminalNow ? 1 : 0;
  const maxFlag = markTerminalOnMax ? 1 : 0;
  const row = await db
    .prepare(
      `UPDATE ingest_jobs
       SET status = CASE WHEN ? = 1 OR (? = 1 AND attempts + 1 >= 5) THEN 'failed' ELSE 'queued' END,
           attempts = attempts + 1,
           lease_token = NULL,
           next_attempt_at = CASE WHEN ? = 1 OR (? = 1 AND attempts + 1 >= 5) THEN NULL ELSE datetime('now', '+' || ? || ' seconds') END,
           completed_at = CASE WHEN ? = 1 OR (? = 1 AND attempts + 1 >= 5) THEN datetime('now') ELSE NULL END,
           error = ?,
           updated_at = datetime('now')
       WHERE id = ? AND status = 'queued' AND lease_token = ?
       RETURNING attempts`
    )
    .bind(forceFlag, maxFlag, forceFlag, maxFlag, safeDelay, forceFlag, maxFlag, errMsg.slice(0, 500), jobId, leaseToken)
    .first<{ attempts: number }>();
  return Number(row?.attempts ?? 1);
}

/**
 * Unified digest-aware R2 validation helper for background Queue / Cron jobs:
 * Inspects stored `paper_versions.pdf_sha256` AND latest `papers.pdf_sha256` before validating
 * so an unpinned legacy row can NEVER have its ETag pinned without cryptographic digest verification!
 */
export async function validatePaperVersionInR2(
  env: Env,
  paperId: string,
  version: number,
  r2Key: string
): Promise<{
  res: { valid: boolean; inconclusive?: boolean; digestMismatch?: boolean; sizeBytes: number; pageCount: number; etag?: string; error?: string };
  observedVersionSha: string | null;
  observedParentSha: string | null;
  observedSizeBytes: number;
}> {
  const digestRow = await env.DB.prepare(
    `SELECT pv.pdf_sha256 AS v_sha,
            pv.size_bytes AS v_size,
            CASE WHEN pv.version = p.latest_version OR COALESCE(p.pdf_r2_key, '') = pv.pdf_r2_key
                 THEN p.pdf_sha256 ELSE NULL END AS p_sha
     FROM paper_versions pv
     JOIN papers p ON p.id = pv.paper_id
     WHERE pv.paper_id = ? AND pv.version = ?`
  )
    .bind(paperId, version)
    .first<{ v_sha: string | null; v_size: number | null; p_sha: string | null }>();

  const observedVersionSha = digestRow?.v_sha ?? null;
  const observedParentSha = digestRow?.p_sha ?? null;
  const observedSizeBytes = Number(digestRow?.v_size ?? 0);
  // Match upload-time validation capacity so large valid PDFs accepted at upload validate cleanly in background too!
  let res = await verifyR2PdfWithDigests(env.PDF_BUCKET, r2Key, [observedVersionSha, observedParentSha], {
    maxReads: 512,
    maxTreeNodes: 16_384,
    maxXrefRows: 262_144,
    maxInflateTotal: 16_777_216,
  });
  // Never silently pin OR destructively quarantine an unpinned row whose R2 size disagrees with a positive recorded size_bytes!
  if (observedSizeBytes > 0 && res.sizeBytes > 0 && res.sizeBytes !== observedSizeBytes) {
    res = {
      ...res,
      valid: false,
      inconclusive: true,
      digestMismatch: false,
      error: `Recorded size_bytes (${observedSizeBytes}) disagrees with R2 object (${res.sizeBytes}); left unpinned for reconciliation`,
    };
  }
  return { res, observedVersionSha, observedParentSha, observedSizeBytes };
}

export async function applyPdfValidationResult(
  db: D1Database,
  opts: {
    jobId: string;
    leaseToken: string;
    paperId: string;
    version: number;
    r2Key: string;
    observedVersionSha?: string | null;
    observedParentSha?: string | null;
    observedSizeBytes?: number;
    res: { valid: boolean; inconclusive?: boolean; digestMismatch?: boolean; sizeBytes: number; pageCount: number; etag?: string; error?: string };
    cacheKv?: KVNamespace;
    /** When set (e.g. Cloudflare Queues consumer), broker owns retry exhaustion: keep queued until `brokerFinalAttempt === true`, then mark failed and still return `'retry'` so Cloudflare Queues routes the final delivery to DLQ! */
    brokerManagedRetries?: boolean;
    brokerFinalAttempt?: boolean;
  }
): Promise<'completed' | 'failed' | 'retry'> {
  const { jobId, leaseToken, paperId, version, r2Key, res } = opts;
  const brokerManaged = Boolean(opts.brokerManagedRetries);
  const brokerFinal = Boolean(opts.brokerFinalAttempt);
  const observedVersionSha = opts.observedVersionSha ?? null;
  const observedParentSha = opts.observedParentSha ?? null;
  const observedSizeBytes = Number(opts.observedSizeBytes ?? 0);
  const today = new Date().toISOString().slice(0, 10);
  const leaseGuard = `EXISTS (SELECT 1 FROM ingest_jobs WHERE id = ? AND status = 'queued' AND lease_token = ?)`;
  const digestGuard = `COALESCE(pdf_sha256, '') = COALESCE(?, '') AND EXISTS (SELECT 1 FROM papers p WHERE p.id = paper_versions.paper_id AND ((paper_versions.version != p.latest_version AND COALESCE(p.pdf_r2_key, '') != paper_versions.pdf_r2_key) OR COALESCE(p.pdf_sha256, '') = COALESCE(?, '')))`;

  if (res.valid) {
    const validEtag = res.etag ?? null;
    const verifiedSha =
      (observedVersionSha && observedVersionSha.trim()) ||
      (observedParentSha && observedParentSha.trim()) ||
      null;
    // ONE atomic D1 batch: statement 1 stamps `val_lease_token = leaseToken` ONLY when ETag, size_bytes, digest, and job lease ALL match;
    // statements 2 & 3 condition strictly on `val_lease_token = leaseToken` — zero partial commit and zero false completion!
    const versionStamped = `EXISTS (SELECT 1 FROM paper_versions WHERE paper_id = ? AND version = ? AND val_lease_token = ?)`;
    const batchRes = await db.batch([
      db
        .prepare(
          `UPDATE paper_versions
           SET size_bytes = CASE WHEN size_bytes = 0 THEN ? ELSE size_bytes END,
               pdf_pages = ?, pdf_etag = COALESCE(NULLIF(TRIM(pdf_etag), ''), ?),
               pdf_sha256 = CASE WHEN TRIM(COALESCE(pdf_sha256, '')) = '' THEN COALESCE(?, pdf_sha256) ELSE pdf_sha256 END,
               validation_status = 'valid', val_lease_token = ?
           WHERE paper_id = ? AND version = ? AND pdf_r2_key = ?
             AND size_bytes = ?
             AND (TRIM(COALESCE(pdf_etag, '')) = '' OR pdf_etag = ?)
             AND ${digestGuard}
             AND ${leaseGuard}`
        )
        .bind(
          res.sizeBytes,
          res.pageCount,
          validEtag,
          verifiedSha,
          leaseToken,
          paperId,
          version,
          r2Key,
          observedSizeBytes,
          validEtag,
          observedVersionSha,
          observedParentSha,
          jobId,
          leaseToken
        ),
      db
        .prepare(
          `UPDATE papers SET pdf_size_bytes = ?, pdf_pages = ?
           WHERE id = ? AND latest_version = ? AND pdf_r2_key = ? AND status != 'withdrawn'
             AND ${versionStamped}
             AND ${leaseGuard}`
        )
        .bind(res.sizeBytes, res.pageCount, paperId, version, r2Key, paperId, version, leaseToken, jobId, leaseToken),
      db
        .prepare(
          `UPDATE ingest_jobs
           SET status = 'completed',
               error = NULL,
               attempts = attempts + 1,
               lease_token = NULL,
               next_attempt_at = NULL,
               completed_at = datetime('now'),
               updated_at = datetime('now')
           WHERE id = ? AND status = 'queued' AND lease_token = ? AND ${versionStamped}`
        )
        .bind(jobId, leaseToken, paperId, version, leaseToken),
    ]);

    if (!batchRes[0]?.meta || batchRes[0].meta.changes === 0) {
      const attempts = await releaseValidationJobRetry(
        db,
        jobId,
        leaseToken,
        'Concurrent digest or pin state change during validation; retrying',
        15,
        !brokerManaged,
        brokerManaged && brokerFinal
      );
      if (brokerManaged) return 'retry';
      return attempts >= 5 ? 'failed' : 'retry';
    }
    return 'completed';
  }

  // Confirmed SHA-256 mismatch on an observed R2 ETag -> atomically quarantine THAT exact version so mismatched
  // bytes are NEVER left publicly downloadable! Require versionRejected stamp on terminal job update so a lost race retries!
  if (res.digestMismatch && res.etag) {
    const mismatchEtag = res.etag;
    const versionRejected = `EXISTS (SELECT 1 FROM paper_versions WHERE paper_id = ? AND version = ? AND val_lease_token = ? AND validation_status = 'rejected')`;
    const rejBatch = await db.batch([
      db
        .prepare(
          `UPDATE paper_versions SET validation_status = 'rejected', val_lease_token = ?
           WHERE paper_id = ? AND version = ? AND pdf_r2_key = ?
             AND size_bytes = ?
             AND (TRIM(COALESCE(pdf_etag, '')) = '' OR pdf_etag = ?)
             AND ${digestGuard}
             AND ${leaseGuard}`
        )
        .bind(leaseToken, paperId, version, r2Key, observedSizeBytes, mismatchEtag, observedVersionSha, observedParentSha, jobId, leaseToken),
      db
        .prepare(
          `UPDATE papers SET status = 'rejected', oai_datestamp = ?
           WHERE id = ? AND latest_version = ? AND pdf_r2_key = ? AND status = 'published'
             AND ${versionRejected}
             AND ${leaseGuard}`
        )
        .bind(today, paperId, version, r2Key, paperId, version, leaseToken, jobId, leaseToken),
      db
        .prepare(
          `UPDATE ingest_jobs
           SET status = 'failed', attempts = attempts + 1, lease_token = NULL, next_attempt_at = NULL,
               error = ?, completed_at = datetime('now'), updated_at = datetime('now')
           WHERE id = ? AND status = 'queued' AND lease_token = ? AND ${versionRejected}`
        )
        .bind((res.error || 'Confirmed SHA-256 mismatch against historical digest').slice(0, 500), jobId, leaseToken, paperId, version, leaseToken),
    ]);
    if (!rejBatch[0]?.meta || rejBatch[0].meta.changes === 0) {
      const attempts = await releaseValidationJobRetry(
        db,
        jobId,
        leaseToken,
        'Concurrent digest/pin change during quarantine; retrying validation',
        15,
        !brokerManaged,
        brokerManaged && brokerFinal
      );
      if (brokerManaged) return 'retry';
      return attempts >= 5 ? 'failed' : 'retry';
    }
    return 'failed';
  }

  // Deterministic budget overrun or un-observed digest issue -> terminal failed without destructive quarantine
  if ((res.inconclusive && res.etag) || res.digestMismatch) {
    await db
      .prepare(
        `UPDATE ingest_jobs
         SET status = 'failed', attempts = attempts + 1, lease_token = NULL, next_attempt_at = NULL,
             error = ?, completed_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ? AND status = 'queued' AND lease_token = ?`
      )
      .bind((res.error || 'PDF exceeded bounded Worker validation budget').slice(0, 500), jobId, leaseToken)
      .run();
    return 'failed';
  }

  // Transient absence, pool saturation, or missing ETag -> reschedule with backoff AND signal `'retry'` so Queue retries up to DLQ!
  if (res.inconclusive || !res.etag) {
    const attempts = await releaseValidationJobRetry(
      db,
      jobId,
      leaseToken,
      res.error || 'Transient missing R2 object/ETag during validation',
      58,
      !brokerManaged,
      brokerManaged && brokerFinal
    );
    if (brokerManaged) return 'retry';
    return attempts >= 5 ? 'failed' : 'retry';
  }

  // ONE atomic D1 batch for definitive structural corruption: require versionRejected stamp on terminal job update!
  const rejEtag = res.etag;
  const versionRejected = `EXISTS (SELECT 1 FROM paper_versions WHERE paper_id = ? AND version = ? AND val_lease_token = ? AND validation_status = 'rejected')`;
  const corruptBatch = await db.batch([
    db
      .prepare(
        `UPDATE paper_versions SET validation_status = 'rejected', val_lease_token = ?
         WHERE paper_id = ? AND version = ? AND pdf_r2_key = ?
           AND size_bytes = ?
           AND (TRIM(COALESCE(pdf_etag, '')) = '' OR pdf_etag = ?)
           AND ${digestGuard}
           AND ${leaseGuard}`
      )
      .bind(leaseToken, paperId, version, r2Key, observedSizeBytes, rejEtag, observedVersionSha, observedParentSha, jobId, leaseToken),
    db
      .prepare(
        `UPDATE papers SET status = 'rejected', oai_datestamp = ?
         WHERE id = ? AND latest_version = ? AND pdf_r2_key = ? AND status = 'published'
           AND ${versionRejected}
           AND ${leaseGuard}`
      )
      .bind(today, paperId, version, r2Key, paperId, version, leaseToken, jobId, leaseToken),
    db
      .prepare(
        `UPDATE ingest_jobs
         SET status = 'failed', attempts = attempts + 1, lease_token = NULL, next_attempt_at = NULL,
             error = ?, completed_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ? AND status = 'queued' AND lease_token = ? AND ${versionRejected}`
      )
      .bind(res.error || 'PDF validation failed', jobId, leaseToken, paperId, version, leaseToken),
  ]);
  if (!corruptBatch[0]?.meta || corruptBatch[0].meta.changes === 0) {
    const attempts = await releaseValidationJobRetry(
      db,
      jobId,
      leaseToken,
      'Concurrent digest/pin change during structural quarantine; retrying validation',
      15,
      !brokerManaged,
      brokerManaged && brokerFinal
    );
    if (brokerManaged) return 'retry';
    return attempts >= 5 ? 'failed' : 'retry';
  }
  return 'failed';
}

export interface ApprovedPublishMetadata {
  expectedDraftRev?: number;
  expectedPdfKey?: string;
  primaryCategory: string;
  crossCategoriesJson: string;
  title: string;
  authorsJson: string;
  aiModelsJson: string;
  abstract: string;
  comments: string;
  reportNo: string;
  journalRef: string;
  doi: string;
  licenseUri: string;
}

/**
 * Zero-copy, TOCTOU-free, idempotent publish for BOTH new submissions AND paper replacements (v2, v3...).
 * - Atomically applies approved metadata + claims `status = 'publishing'` at the expected `draft_rev` in ONE statement!
 * - Uses unique `publish_claim_id` AND `published_submissions(submission_id PRIMARY KEY)` so stale publishers can NEVER double-publish!
 * - Replacement guards on exact observed `(latest_version, status)` so concurrent rejection can NEVER be silently undone!
 */
export async function publishSubmission(
  env: Env,
  submissionId: string,
  user: UserRow,
  approved?: ApprovedPublishMetadata
): Promise<{ paperId: string; version: number; pdfKey: string; jobId: string }> {
  // Fast idempotency check against durable published_submissions ledger
  const alreadyPublished = await env.DB.prepare(
    `SELECT ps.paper_id, ps.version, s.pdf_r2_key
     FROM published_submissions ps
     JOIN submissions s ON s.id = ps.submission_id
     WHERE ps.submission_id = ? AND s.user_id = ?`
  )
    .bind(submissionId, user.id)
    .first<{ paper_id: string; version: number; pdf_r2_key: string | null }>();
  if (alreadyPublished) {
    return {
      paperId: alreadyPublished.paper_id,
      version: Number(alreadyPublished.version),
      pdfKey: alreadyPublished.pdf_r2_key || '',
      jobId: '',
    };
  }

  // 1. Atomic claim (+ optional atomic metadata apply & draft_rev CAS!) + exact snapshot read via RETURNING *
  const claimId = `clm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  let lockedSub: SubmissionRow | null = null;
  if (approved) {
    const revClause = approved.expectedDraftRev !== undefined ? ' AND draft_rev = ?' : '';
    const pdfClause = approved.expectedPdfKey !== undefined ? " AND COALESCE(pdf_r2_key, '') = ?" : '';
    const binds: unknown[] = [
      approved.primaryCategory,
      approved.crossCategoriesJson,
      approved.title,
      approved.authorsJson,
      approved.aiModelsJson,
      approved.abstract,
      approved.comments,
      approved.reportNo,
      approved.journalRef,
      approved.doi,
      approved.licenseUri,
      claimId,
      submissionId,
      user.id,
    ];
    if (approved.expectedDraftRev !== undefined) binds.push(approved.expectedDraftRev);
    if (approved.expectedPdfKey !== undefined) binds.push(approved.expectedPdfKey);
    lockedSub = await env.DB.prepare(
      `UPDATE submissions
       SET primary_category = ?, cross_categories_json = ?, title = ?, authors_json = ?, ai_models_json = ?,
           abstract = ?, comments = ?, report_no = ?, journal_ref = ?, doi = ?, license_uri = ?,
           policy_accepted = 1, author_certified = 1,
           status = 'publishing', publish_claim_id = ?, draft_rev = draft_rev + 1, updated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')${revClause}${pdfClause}
         AND NOT EXISTS (
           SELECT 1 FROM multipart_uploads
           WHERE submission_id = submissions.id AND status IN ('in_progress', 'completing', 'aborting', 'assembled')
             AND (base_draft_rev IS NULL OR base_draft_rev = submissions.draft_rev)
         )
       RETURNING *`
    )
      .bind(...binds)
      .first<SubmissionRow>();
  } else {
    lockedSub = await env.DB.prepare(
      `UPDATE submissions
       SET status = 'publishing', publish_claim_id = ?, draft_rev = draft_rev + 1, updated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')
         AND NOT EXISTS (
           SELECT 1 FROM multipart_uploads
           WHERE submission_id = submissions.id AND status IN ('in_progress', 'completing', 'aborting', 'assembled')
             AND (base_draft_rev IS NULL OR base_draft_rev = submissions.draft_rev)
         )
       RETURNING *`
    )
      .bind(claimId, submissionId, user.id)
      .first<SubmissionRow>();
  }

  if (!lockedSub) {
    const existingPub = await env.DB.prepare(
      `SELECT ps.paper_id, ps.version, s.pdf_r2_key
       FROM published_submissions ps
       JOIN submissions s ON s.id = ps.submission_id
       WHERE ps.submission_id = ? AND s.user_id = ?`
    )
      .bind(submissionId, user.id)
      .first<{ paper_id: string; version: number; pdf_r2_key: string | null }>();
    if (existingPub) {
      return {
        paperId: existingPub.paper_id,
        version: Number(existingPub.version),
        pdfKey: existingPub.pdf_r2_key || '',
        jobId: '',
      };
    }
    const err = new Error('Submission draft was modified concurrently or is already being published');
    (err as Error & { status?: number }).status = 409;
    throw err;
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const announcedDate = nowIso.slice(0, 10);
  const todayYymm = `${String(now.getUTCFullYear()).slice(-2)}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

  const authors = parseAuthors(lockedSub.authors_json);
  const authorsText = authors.map((a) => a.name).join(', ');
  const crossCats: string[] = (() => {
    try {
      const arr = JSON.parse(lockedSub.cross_categories_json);
      return Array.isArray(arr)
        ? arr.filter((c) => typeof c === 'string' && CATEGORY_MAP.has(c) && c !== lockedSub.primary_category)
        : [];
    } catch {
      return [];
    }
  })();

  const allCats = Array.from(new Set([lockedSub.primary_category, ...crossCats]));
  const submitterName = `${user.first_name} ${user.last_name}`.trim() || user.username;
  const pdfKey = lockedSub.pdf_r2_key || '';
  const srcKey = lockedSub.src_r2_key || null;

  try {
    // Validate the locked snapshot itself (zero TOCTOU!)
    if (lockedSub.policy_accepted !== 1) {
      throw new Error('Submission policy and distribution license must be accepted');
    }
    if (!CATEGORY_MAP.has(lockedSub.primary_category)) {
      throw new Error('Invalid primary category');
    }
    if (!lockedSub.title.trim() || !lockedSub.abstract.trim() || authors.length === 0) {
      throw new Error('Title, at least one author, and abstract are required');
    }
    if (pdfKey.startsWith('staging/') || (srcKey && srcKey.startsWith('staging/'))) {
      throw new Error('Staging objects cannot be published directly');
    }
    if (!pdfKey && !lockedSub.target_paper_id) {
      throw new Error('A validated PDF manuscript is required to publish');
    }

    // Legacy uploaded drafts predating migration 0008 may have pdf_r2_key without pdf_etag:
    // verify against stored pdf_sha256 + structural PDF check BEFORE publishing so production never 404s!
    let verifiedDraftEtag = lockedSub.pdf_etag && lockedSub.pdf_etag.trim() ? lockedSub.pdf_etag.trim() : null;
    let verifiedDraftPages = lockedSub.pdf_pages ?? 0;
    const verifiedDraftSize = lockedSub.pdf_size_bytes || 0;
    // Reject any legacy zero-size PDF attachment lacking a recorded quota charge (prevents permanently quota-free storage!)
    if (pdfKey && verifiedDraftSize <= 0) {
      const err = new Error('Uploaded draft PDF lacks a recorded quota charge; please re-upload PDF before publishing');
      (err as Error & { status?: number }).status = 422;
      throw err;
    }
    if (pdfKey && !verifiedDraftEtag) {
      const legacyCheck = await verifyR2PdfWithDigests(env.PDF_BUCKET, pdfKey, [lockedSub.pdf_sha256], {
        maxReads: 512,
        maxTreeNodes: 16_384,
        maxXrefRows: 262_144,
        maxInflateTotal: 16_777_216,
        isolatePooled: true,
      });
      if (!legacyCheck.valid || !legacyCheck.etag) {
        const err = new Error(
          legacyCheck.error || 'Uploaded draft PDF could not be verified against storage; please re-upload PDF before publishing'
        ) as Error & { status?: number; retryable?: boolean };
        err.status = legacyCheck.retryable ? 503 : 422;
        if (legacyCheck.retryable) err.retryable = true;
        throw err;
      }
      // Reject unexplained size drift rather than mutating recorded charged pdf_size_bytes (Codex P1 #8)!
      if (verifiedDraftSize > 0 && legacyCheck.sizeBytes !== verifiedDraftSize) {
        const err = new Error('Uploaded draft PDF size disagrees with stored R2 object; please re-upload PDF');
        (err as Error & { status?: number }).status = 422;
        throw err;
      }
      verifiedDraftEtag = legacyCheck.etag;
      verifiedDraftPages = legacyCheck.pageCount;
      await env.DB.prepare(
        `UPDATE submissions SET pdf_etag = ?, pdf_pages = ?
         WHERE id = ? AND status = 'publishing' AND publish_claim_id = ? AND pdf_r2_key = ?`
      )
        .bind(verifiedDraftEtag, verifiedDraftPages, lockedSub.id, claimId, pdfKey)
        .run();
    }

    // CASE A: Replacement of an existing owned paper (v2, v3, ...)
    if (lockedSub.target_paper_id) {
      const existing = await env.DB.prepare(
        `SELECT * FROM papers WHERE id = ? AND submitter_user_id = ? AND status IN ('published', 'rejected')`
      )
        .bind(lockedSub.target_paper_id, user.id)
        .first<PaperRow>();
      if (!existing) {
        const err = new Error('Target paper not found, withdrawn, or not owned by your account');
        (err as Error & { status?: number }).status = 400;
        throw err;
      }
      if (existing.status === 'rejected' && !pdfKey) {
        const err = new Error('A new valid PDF manuscript is required to replace a rejected article');
        (err as Error & { status?: number }).status = 400;
        throw err;
      }
      if (existing.latest_version >= 200) {
        const err = new Error('Maximum version count (200) reached for this article');
        (err as Error & { status?: number }).status = 400;
        throw err;
      }
      // Require the exact reviewed base version for EVERY replacement (both metadata-only AND PDF replacements)!
      if (lockedSub.target_base_version === null || lockedSub.target_base_version === undefined || existing.latest_version !== Number(lockedSub.target_base_version)) {
        const err = new Error('Target article changed since this replacement draft was created; please start a fresh replacement');
        (err as Error & { status?: number }).status = 409;
        throw err;
      }

      const [prevPcRows, prevVerRow] = await Promise.all([
        env.DB.prepare(`SELECT category, announced_date FROM paper_categories WHERE paper_id = ?`)
          .bind(existing.id)
          .all<{ category: string; announced_date: string }>(),
        env.DB.prepare(
          `SELECT pdf_r2_key, validation_status, pdf_etag, pdf_pages, pdf_sha256, size_bytes
           FROM paper_versions WHERE paper_id = ? AND version = ?`
        )
          .bind(existing.id, existing.latest_version)
          .first<{
            pdf_r2_key: string | null;
            validation_status: string;
            pdf_etag: string | null;
            pdf_pages: number | null;
            pdf_sha256: string | null;
            size_bytes: number | null;
          }>(),
      ]);

      const nextVersion = existing.latest_version + 1;
      const replacedPdf = Boolean(pdfKey);
      if (!replacedPdf) {
        if (
          !prevVerRow ||
          prevVerRow.validation_status !== 'valid' ||
          !prevVerRow.pdf_r2_key ||
          prevVerRow.pdf_r2_key !== (existing.pdf_r2_key || '')
        ) {
          const err = new Error('Previous article version PDF is not eligible for metadata-only replacement; please upload a new PDF');
          (err as Error & { status?: number }).status = 409;
          throw err;
        }
        const vSha = (prevVerRow.pdf_sha256 ?? '').trim().toLowerCase();
        const pSha = (existing.pdf_sha256 ?? '').trim().toLowerCase();
        if (vSha && pSha && vSha !== pSha) {
          const err = new Error('Previous article version digest mismatch; please upload a fresh PDF');
          (err as Error & { status?: number }).status = 409;
          throw err;
        }
      }
      const finalPdfKey = pdfKey || existing.pdf_r2_key || '';
      // Inherit previous TeX source ONLY on metadata-only revisions; a new PDF without a new source clears src_r2_key!
      const finalSrcKey = srcKey ? srcKey : replacedPdf ? null : existing.src_r2_key || null;
      const finalHasSrc = finalSrcKey ? 1 : 0;
      const inheritedSize =
        Number(prevVerRow?.size_bytes ?? 0) > 0 ? Number(prevVerRow!.size_bytes) : existing.pdf_size_bytes;
      const finalSize = replacedPdf ? verifiedDraftSize : inheritedSize;
      const inheritedSha = (prevVerRow?.pdf_sha256 ?? '').trim().toLowerCase() || (existing.pdf_sha256 ?? '').trim().toLowerCase() || null;
      const finalSha256 = replacedPdf ? lockedSub.pdf_sha256 || null : inheritedSha;
      // Persist validated ETag pin & page count on publish; inherit exact pin on metadata-only replacements!
      const finalEtag = replacedPdf ? verifiedDraftEtag : (prevVerRow?.pdf_etag ?? null);
      const finalPages = replacedPdf ? verifiedDraftPages : (prevVerRow?.pdf_pages ?? existing.pdf_pages ?? 0);
      const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const nextDoi = lockedSub.doi ? lockedSub.doi : existing.doi || null;

      // Guard EVERY write on claim still active AND target paper STILL at exact observed (latest_version, status)!
      const claimGuard = `EXISTS (SELECT 1 FROM published_submissions WHERE submission_id = ? AND paper_id = ? AND version = ?)`;

      const stmts: D1PreparedStatement[] = [
        env.DB.prepare(
          `INSERT INTO published_submissions (submission_id, paper_id, version)
           SELECT s.id, ?, ?
           FROM submissions s
           JOIN papers p ON p.id = ? AND p.latest_version = ? AND p.status = ?
           WHERE s.id = ? AND s.status = 'publishing' AND s.publish_claim_id = ?`
        ).bind(existing.id, nextVersion, existing.id, existing.latest_version, existing.status, lockedSub.id, claimId),
        // Preserve any still-null snapshot fields AND historical parent pdf_sha256 on the outgoing version BEFORE updating papers!
        env.DB.prepare(
          `UPDATE paper_versions
           SET license_uri = COALESCE(license_uri, ?),
               doi = COALESCE(doi, ?),
               journal_ref = COALESCE(journal_ref, ?),
               report_no = COALESCE(report_no, ?),
               primary_category = COALESCE(primary_category, ?),
               categories_json = COALESCE(categories_json, ?),
               comments = COALESCE(comments, ?),
               pdf_sha256 = CASE WHEN TRIM(COALESCE(pdf_sha256, '')) = '' AND pdf_r2_key = ? THEN ? ELSE pdf_sha256 END
           WHERE paper_id = ? AND version = ? AND ${claimGuard}`
        ).bind(
          existing.license_uri,
          existing.doi ?? null,
          existing.journal_ref ?? null,
          existing.report_no ?? null,
          existing.primary_category,
          existing.categories_json,
          existing.comments ?? null,
          existing.pdf_r2_key ?? '',
          existing.pdf_sha256 ?? null,
          existing.id,
          existing.latest_version,
          lockedSub.id,
          existing.id,
          nextVersion
        ),
        env.DB.prepare(
          `UPDATE papers
           SET latest_version = ?, title = ?, abstract = ?, authors_json = ?, ai_models_json = ?, authors_text = ?,
               primary_category = ?, categories_json = ?, categories_text = ?,
               comments = ?, journal_ref = ?, report_no = ?, doi = COALESCE(NULLIF(?, ''), doi),
               msc_class = ?, acm_class = ?,
               license_uri = ?, updated_at = ?, oai_datestamp = ?, status = 'published', withdrawal_reason = NULL,
               has_src = ?,
               pdf_size_bytes = ?, pdf_pages = ?, pdf_sha256 = ?, pdf_r2_key = ?, src_r2_key = ?
           WHERE id = ? AND latest_version = ? AND status = ? AND ${claimGuard}`
        ).bind(
          nextVersion,
          lockedSub.title,
          lockedSub.abstract,
          lockedSub.authors_json,
          lockedSub.ai_models_json,
          authorsText,
          lockedSub.primary_category,
          JSON.stringify(allCats),
          allCats.join(' '),
          lockedSub.comments || null,
          lockedSub.journal_ref || null,
          lockedSub.report_no || null,
          lockedSub.doi || null,
          lockedSub.msc_class || null,
          lockedSub.acm_class || null,
          lockedSub.license_uri,
          nowIso,
          announcedDate,
          finalHasSrc,
          finalSize,
          finalPages,
          finalSha256,
          finalPdfKey,
          finalSrcKey,
          existing.id,
          existing.latest_version,
          existing.status,
          lockedSub.id,
          existing.id,
          nextVersion
        ),
        env.DB.prepare(
          `INSERT INTO paper_versions (
             paper_id, version, submitted_at, size_bytes, pdf_r2_key, src_r2_key,
             pdf_sha256, pdf_etag, pdf_pages, source_type, validation_status, title, authors_json, ai_models_json, abstract,
             comments, license_uri, doi, journal_ref, report_no, primary_category, categories_json
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'valid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${claimGuard}`
        ).bind(
          existing.id,
          nextVersion,
          nowIso,
          finalSize,
          finalPdfKey,
          finalSrcKey,
          finalSha256,
          finalEtag,
          finalPages,
          finalSrcKey ? 'pdftex' : 'pdf',
          lockedSub.title,
          lockedSub.authors_json,
          lockedSub.ai_models_json,
          lockedSub.abstract,
          lockedSub.comments || null,
          lockedSub.license_uri,
          nextDoi,
          lockedSub.journal_ref || null,
          lockedSub.report_no || null,
          lockedSub.primary_category,
          JSON.stringify(allCats),
          lockedSub.id,
          existing.id,
          nextVersion
        ),
        env.DB.prepare(
          `UPDATE submissions SET status = 'published', paper_id = ?, publish_claim_id = NULL, updated_at = datetime('now')
           WHERE id = ? AND status = 'publishing' AND publish_claim_id = ? AND ${claimGuard}`
        ).bind(existing.id, lockedSub.id, claimId, lockedSub.id, existing.id, nextVersion),
        env.DB.prepare(
          `INSERT INTO ingest_jobs (id, paper_id, job_type, status, payload_json, broker_managed)
           SELECT ?, ?, 'validate_pdf', 'queued', ?, ?
           WHERE ${claimGuard}`
        ).bind(jobId, existing.id, JSON.stringify({ version: nextVersion, r2Key: finalPdfKey }), env.INGEST_QUEUE ? 1 : 0, lockedSub.id, existing.id, nextVersion),
        // Refresh paper_categories under today's actual replacement listing date
        env.DB.prepare(`DELETE FROM paper_categories WHERE paper_id = ? AND ${claimGuard}`).bind(existing.id, lockedSub.id, existing.id, nextVersion),
      ];

      allCats.forEach((cat, idx) => {
        const archive = getArchiveForCategory(cat);
        const group = getGroupForCategory(cat);
        stmts.push(
          env.DB.prepare(
            `INSERT INTO paper_categories (paper_id, category, archive, group_id, is_primary, announced_date, yymm, listing_type)
             SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${claimGuard}`
          ).bind(existing.id, cat, archive, group.id, idx === 0 ? 1 : 0, announcedDate, todayYymm, idx === 0 ? 'replace' : 'cross', lockedSub.id, existing.id, nextVersion)
        );
      });

      // Decrement previous visible day counts (ONLY if previously published!) and increment today's replacement day counts!
      if (existing.status === 'published' && (prevPcRows.results?.length ?? 0) > 0) {
        const prevByDate = new Map<string, Set<string>>();
        for (const r of prevPcRows.results ?? []) {
          const s = prevByDate.get(r.announced_date) ?? new Set<string>();
          for (const subj of uniqueSubjectsForCategories([r.category])) s.add(subj);
          prevByDate.set(r.announced_date, s);
        }
        for (const [d, subjs] of prevByDate.entries()) {
          for (const subj of subjs) {
            stmts.push(
              env.DB.prepare(
                `UPDATE category_day_counts SET paper_count = MAX(0, paper_count - 1)
                 WHERE subject = ? AND announced_date = ? AND ${claimGuard}`
              ).bind(subj, d, lockedSub.id, existing.id, nextVersion)
            );
          }
        }
      }
      for (const subj of uniqueSubjectsForCategories(allCats)) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO category_day_counts (subject, announced_date, yymm, paper_count)
             SELECT ?, ?, ?, 1 WHERE ${claimGuard}
             ON CONFLICT(subject, announced_date) DO UPDATE SET paper_count = paper_count + 1`
          ).bind(subj, announcedDate, todayYymm, lockedSub.id, existing.id, nextVersion)
        );
      }

      const batchRes = await env.DB.batch(stmts);
      if (!batchRes[0]?.meta || batchRes[0].meta.changes === 0) {
        const conflictErr = new Error('Target article or draft was modified concurrently; please refresh and retry replacement');
        (conflictErr as Error & { status?: number }).status = 409;
        throw conflictErr;
      }
      const rollupStmts: D1PreparedStatement[] = [];
      if (existing.status === 'published') {
        rollupStmts.push(...bumpHomeRollup(env.DB, existing, -1));
      }
      rollupStmts.push(
        ...bumpHomeRollup(
          env.DB,
          {
            journal_ref: lockedSub.journal_ref || null,
            comments: lockedSub.comments || null,
            announced_date: announcedDate,
            submitted_at: existing.submitted_at,
          },
          1
        )
      );
      await env.DB.batch(rollupStmts).catch(() => {});
      await invalidateHomeCache(env.CACHE_KV);
      return { paperId: existing.id, version: nextVersion, pdfKey: finalPdfKey, jobId };
    }

    // CASE B: New paper submission -> allocate monotonic YYMM.NNNNN ID
    const { id: paperId, yymm, seq } = await allocateNextArxivId(env.DB, now);
    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const claimGuard = `EXISTS (SELECT 1 FROM published_submissions WHERE submission_id = ? AND paper_id = ? AND version = 1)`;

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO published_submissions (submission_id, paper_id, version)
         SELECT id, ?, 1 FROM submissions WHERE id = ? AND status = 'publishing' AND publish_claim_id = ?`
      ).bind(paperId, lockedSub.id, claimId),
      env.DB.prepare(
        `INSERT INTO papers (
          id, yymm, seq_num, latest_version, title, abstract,
          authors_json, ai_models_json, authors_text, primary_category, categories_json, categories_text,
          comments, journal_ref, report_no, doi, msc_class, acm_class, license_uri,
          submitter_user_id, submitter_name, submitter_email,
          submitted_at, updated_at, announced_date, oai_datestamp, status, is_seed,
          has_pdf, has_html, has_src, pdf_size_bytes, pdf_pages, pdf_sha256, pdf_r2_key, src_r2_key
        )
        SELECT ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', 0, 1, 0, ?, ?, ?, ?, ?, ?
        WHERE ${claimGuard}`
      ).bind(
        paperId,
        yymm,
        seq,
        lockedSub.title,
        lockedSub.abstract,
        lockedSub.authors_json,
        lockedSub.ai_models_json,
        authorsText,
        lockedSub.primary_category,
        JSON.stringify(allCats),
        allCats.join(' '),
        lockedSub.comments || null,
        lockedSub.journal_ref || null,
        lockedSub.report_no || null,
        lockedSub.doi || null,
        lockedSub.msc_class || null,
        lockedSub.acm_class || null,
        lockedSub.license_uri,
        user.id,
        submitterName,
        user.email_verified === 1 ? user.email : 'unverified@ai-rxiv.invalid',
        nowIso,
        nowIso,
        announcedDate,
        announcedDate,
        srcKey ? 1 : 0,
        verifiedDraftSize,
        verifiedDraftPages,
        lockedSub.pdf_sha256 || null,
        pdfKey,
        srcKey,
        lockedSub.id,
        paperId
      ),
      env.DB.prepare(
        `INSERT INTO paper_versions (
           paper_id, version, submitted_at, size_bytes, pdf_r2_key, src_r2_key,
           pdf_sha256, pdf_etag, pdf_pages, source_type, validation_status, title, authors_json, ai_models_json, abstract,
           comments, license_uri, doi, journal_ref, report_no, primary_category, categories_json
         )
         SELECT ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'valid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE ${claimGuard}`
      ).bind(
        paperId,
        nowIso,
        verifiedDraftSize,
        pdfKey,
        srcKey,
        lockedSub.pdf_sha256 || null,
        verifiedDraftEtag,
        verifiedDraftPages,
        srcKey ? 'pdftex' : 'pdf',
        lockedSub.title,
        lockedSub.authors_json,
        lockedSub.ai_models_json,
        lockedSub.abstract,
        lockedSub.comments || null,
        lockedSub.license_uri,
        lockedSub.doi || null,
        lockedSub.journal_ref || null,
        lockedSub.report_no || null,
        lockedSub.primary_category,
        JSON.stringify(allCats),
        lockedSub.id,
        paperId
      ),
      env.DB.prepare(
        `UPDATE submissions SET status = 'published', paper_id = ?, publish_claim_id = NULL, updated_at = datetime('now')
         WHERE id = ? AND status = 'publishing' AND publish_claim_id = ? AND ${claimGuard}`
      ).bind(paperId, lockedSub.id, claimId, lockedSub.id, paperId),
      env.DB.prepare(
        `INSERT INTO ingest_jobs (id, paper_id, job_type, status, payload_json, broker_managed)
         SELECT ?, ?, 'validate_pdf', 'queued', ?, ?
         WHERE ${claimGuard}`
      ).bind(jobId, paperId, JSON.stringify({ version: 1, r2Key: pdfKey }), env.INGEST_QUEUE ? 1 : 0, lockedSub.id, paperId),
    ];

    allCats.forEach((cat, idx) => {
      const archive = getArchiveForCategory(cat);
      const group = getGroupForCategory(cat);
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO paper_categories (paper_id, category, archive, group_id, is_primary, announced_date, yymm, listing_type)
           SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${claimGuard}`
        ).bind(paperId, cat, archive, group.id, idx === 0 ? 1 : 0, announcedDate, yymm, idx === 0 ? 'new' : 'cross', lockedSub.id, paperId)
      );
    });

    for (const subj of uniqueSubjectsForCategories(allCats)) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO category_day_counts (subject, announced_date, yymm, paper_count)
           SELECT ?, ?, ?, 1 WHERE ${claimGuard}
           ON CONFLICT(subject, announced_date) DO UPDATE SET paper_count = paper_count + 1`
        ).bind(subj, announcedDate, yymm, lockedSub.id, paperId)
      );
    }

    const batchRes = await env.DB.batch(stmts);
    if (!batchRes[0]?.meta || batchRes[0].meta.changes === 0) {
      throw new Error('Publication claim expired before commit');
    }
    await env.DB.batch(
      bumpHomeRollup(
        env.DB,
        {
          journal_ref: lockedSub.journal_ref || null,
          comments: lockedSub.comments || null,
          announced_date: announcedDate,
          submitted_at: nowIso,
        },
        1
      )
    ).catch(() => {});
    await invalidateHomeCache(env.CACHE_KV);
    return { paperId, version: 1, pdfKey, jobId };
  } catch (err) {
    // Only release OUR own claim generation! Never unlock a newer publisher's claim!
    await env.DB.prepare(
      `UPDATE submissions SET status = 'files_uploaded', publish_claim_id = NULL, updated_at = datetime('now')
       WHERE id = ? AND status = 'publishing' AND publish_claim_id = ?`
    )
      .bind(lockedSub.id, claimId)
      .run()
      .catch(() => {});

    // If a concurrent publisher already committed this submission, return its canonical paperId cleanly!
    const committed = await env.DB.prepare(
      `SELECT paper_id, version FROM published_submissions WHERE submission_id = ?`
    )
      .bind(lockedSub.id)
      .first<{ paper_id: string; version: number }>();
    if (committed) {
      return { paperId: committed.paper_id, version: Number(committed.version), pdfKey, jobId: '' };
    }
    throw err;
  }
}

export async function withdrawPaper(
  env: Env,
  paperId: string,
  userId: string,
  isAdmin: boolean,
  reason: string
): Promise<boolean> {
  // ONLY allow withdrawing currently-published papers (NEVER make a rejected/quarantined paper public!)
  const existing = await env.DB.prepare(
    isAdmin
      ? `SELECT * FROM papers WHERE id = ? AND status IN ('published', 'withdrawn')`
      : `SELECT * FROM papers WHERE id = ? AND submitter_user_id = ? AND status IN ('published', 'withdrawn')`
  )
    .bind(...(isAdmin ? [paperId] : [paperId, userId]))
    .first<PaperRow>();

  if (!existing) return false;
  if (existing.status === 'withdrawn') return true;

  const nextVersion = existing.latest_version + 1;
  const nowIso = new Date().toISOString();
  const oaiDatestamp = nowIso.slice(0, 10);
  const cleanReason = reason.trim().slice(0, 500) || 'Withdrawn by author.';

  const batchRes = await env.DB.batch([
    env.DB.prepare(
      `UPDATE papers
       SET status = 'withdrawn', withdrawal_reason = ?, latest_version = ?, updated_at = ?, oai_datestamp = ?,
           comments = ?
       WHERE id = ? AND latest_version = ? AND status = 'published'`
    ).bind(cleanReason, nextVersion, nowIso, oaiDatestamp, `Withdrawn: ${cleanReason}`, paperId, existing.latest_version),
    env.DB.prepare(
      `UPDATE paper_versions
       SET license_uri = COALESCE(license_uri, ?),
           doi = COALESCE(doi, ?),
           journal_ref = COALESCE(journal_ref, ?),
           report_no = COALESCE(report_no, ?),
           primary_category = COALESCE(primary_category, ?),
           categories_json = COALESCE(categories_json, ?),
           comments = COALESCE(comments, ?),
           pdf_sha256 = CASE WHEN TRIM(COALESCE(pdf_sha256, '')) = '' AND pdf_r2_key = ? THEN ? ELSE pdf_sha256 END
       WHERE paper_id = ? AND version = ?
         AND EXISTS (SELECT 1 FROM papers WHERE id = ? AND status = 'withdrawn' AND latest_version = ?)`
    ).bind(
      existing.license_uri,
      existing.doi ?? null,
      existing.journal_ref ?? null,
      existing.report_no ?? null,
      existing.primary_category,
      existing.categories_json,
      existing.comments ?? null,
      existing.pdf_r2_key ?? '',
      existing.pdf_sha256 ?? null,
      paperId,
      existing.latest_version,
      paperId,
      nextVersion
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO paper_versions (
         paper_id, version, submitted_at, size_bytes, pdf_r2_key, source_type, validation_status,
         title, authors_json, ai_models_json, abstract, comments, license_uri, doi, journal_ref, report_no,
         primary_category, categories_json
       )
       SELECT ?, ?, ?, 0, NULL, 'withdrawn', 'valid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM papers WHERE id = ? AND status = 'withdrawn' AND latest_version = ?)`
    ).bind(
      paperId,
      nextVersion,
      nowIso,
      existing.title,
      existing.authors_json,
      existing.ai_models_json,
      existing.abstract,
      cleanReason,
      existing.license_uri,
      existing.doi ?? null,
      existing.journal_ref ?? null,
      existing.report_no ?? null,
      existing.primary_category,
      existing.categories_json,
      paperId,
      nextVersion
    ),
  ]);

  if (batchRes[0]?.meta && batchRes[0].meta.changes > 0) {
    await env.DB.batch(bumpHomeRollup(env.DB, existing, -1)).catch(() => {});
    await invalidateHomeCache(env.CACHE_KV);
    return true;
  }
  // Idempotent success if a concurrent withdrawal already completed!
  const after = await env.DB.prepare(`SELECT status FROM papers WHERE id = ?`).bind(paperId).first<{ status: string }>();
  return after?.status === 'withdrawn';
}

/**
 * Atomic per-paper batch ingestion:
 * - Deduplicates incoming IDs before writing.
 * - Uses `INSERT OR IGNORE` when `allowOverwrite === false` so concurrent races can NEVER overwrite a user-owned paper.
 * - When `allowOverwrite === true`, restricts `ON CONFLICT DO UPDATE` with `WHERE papers.submitter_user_id IS NULL`.
 * - Never splits one paper's dependent statements (paper + versions + categories + rollups + id_counters) across D1 batches.
 */
export async function ingestPaperBatch(
  env: Env,
  items: {
    id: string;
    title: string;
    abstract: string;
    authors: { name: string; affiliation?: string }[];
    aiModels?: string[];
    sciscapeDigest?: string;
    primaryCategory: string;
    categories: string[];
    comments?: string | null;
    journalRef?: string | null;
    reportNo?: string | null;
    mscClass?: string | null;
    acmClass?: string | null;
    doi?: string | null;
    licenseUri?: string;
    submitterName: string;
    submittedAt: string;
    updatedAt?: string;
    announcedDate: string;
    pdfSizeBytes?: number;
    pdfSha256?: string | null;
    hasPdf?: boolean;
    hasHtml?: boolean;
    isSeed?: boolean;
    blogLinksCount?: number;
    dblpUrl?: string | null;
    versions?: { version: number; submittedAt: string; sizeBytes: number }[];
  }[],
  options: { allowOverwrite?: boolean } = {}
): Promise<{ ingested: number; ids: string[]; conflicts: string[] }> {
  if (items.length === 0) return { ingested: 0, ids: [], conflicts: [] };

  // Deduplicate IDs within the request so duplicate items cannot inflate rollups
  const deduped = new Map<string, (typeof items)[number]>();
  const conflicts: string[] = [];
  for (const it of items) {
    if (deduped.has(it.id)) {
      conflicts.push(it.id);
    } else {
      deduped.set(it.id, it);
    }
  }
  const uniqueItems = Array.from(deduped.values());

  const allowOverwrite = options.allowOverwrite === true;
  const ids: string[] = [];
  const todayUtc = new Date().toISOString().slice(0, 10);
  const existingMap = new Map<
    string,
    {
      submitter_user_id: string | null;
      latest_version: number;
      categories_json: string;
      announced_date: string;
      updated_at: string;
      ingest_token: string | null;
      status: string;
      pdf_sha256: string | null;
      ai_models_json: string;
      journal_ref: string | null;
      comments: string | null;
      submitted_at: string;
    }
  >();

  const idList = uniqueItems.map((i) => i.id);
  const ph = idList.map(() => '?').join(',');
  const existingRows = await env.DB.prepare(
    `SELECT id, submitter_user_id, latest_version, categories_json, announced_date, updated_at, ingest_token, status, pdf_sha256, ai_models_json, journal_ref, comments, submitted_at FROM papers WHERE id IN (${ph})`
  )
    .bind(...idList)
    .all<{
      id: string;
      submitter_user_id: string | null;
      latest_version: number;
      categories_json: string;
      announced_date: string;
      updated_at: string;
      ingest_token: string | null;
      status: string;
      pdf_sha256: string | null;
      ai_models_json: string;
      journal_ref: string | null;
      comments: string | null;
      submitted_at: string;
    }>();
  for (const r of existingRows.results ?? []) {
    existingMap.set(r.id, r);
  }

  // Execute each paper in its own atomic SQLite transaction (`env.DB.batch`):
  // - New papers use strict `INSERT INTO papers` (NO `OR IGNORE`) so if another writer wins the ID race,
  //   SQLite rolls back the ENTIRE paper transaction (zero partial versions, categories, or count increments!)
  // - Overwrites require `submitter_user_id IS NULL AND updated_at = ?` CAS and guard all dependent writes!
  for (const input of uniqueItems) {
    const existing = existingMap.get(input.id);
    if (existing && (!allowOverwrite || existing.submitter_user_id !== null)) {
      conflicts.push(input.id);
      continue;
    }

    // Derive listing & rollup yymm from the SAME effective announcement date so monthly listings and
    // category_day_counts (keyed by subject + announced_date) NEVER split across different months!
    const effectiveAnnouncedDate = existing ? existing.announced_date : input.announcedDate;
    const yymm = /^\d{4}-\d{2}-\d{2}$/.test(effectiveAnnouncedDate)
      ? `${effectiveAnnouncedDate.slice(2, 4)}${effectiveAnnouncedDate.slice(5, 7)}`
      : extractYymm(input.id);
    const seqMatch = input.id.replace(/^ai-rxiv\//, '').match(/^(\d{4})\.(\d{4,6})$/);
    const seq = seqMatch ? Number(seqMatch[2]) : 0;

    // Omitted fields on a metadata-only overwrite preserve an existing disclosure.
    const modelsJson = input.aiModels === undefined ? existing?.ai_models_json ?? '[]' : JSON.stringify(input.aiModels);
    const versions = input.versions ?? [
      { version: 1, submittedAt: input.submittedAt, sizeBytes: input.pdfSizeBytes ?? 0 },
    ];
    const latestVersion = versions[versions.length - 1].version;
    // Never allow a default v1 overwrite to clobber a multi-version paper's parent row or reject it based on v1!
    if (existing && existing.latest_version > 1 && latestVersion !== existing.latest_version) {
      conflicts.push(input.id);
      continue;
    }
    let latestSize = versions[versions.length - 1].sizeBytes;
    let hasPdf = input.isSeed ? 1 : 0;
    let pdfPages = 0;
    // Verified SHA-256 populated ONLY after cryptographic verification against the R2 object!
    let pdfSha256: string | null = null;
    let pdfEtag: string | null = null;
    const hasSrc = input.isSeed ? 1 : 0;
    let pdfKey: string | null = input.isSeed ? pdfKeyForPaper(input.id, latestVersion) : null;
    const srcKey = hasSrc ? srcKeyForPaper(input.id, latestVersion) : null;

    // Fail-closed R2 verification for admin batch-ingested papers claiming pre-uploaded PDFs:
    // Verifies BOTH any caller-supplied `input.pdfSha256` AND any existing stored `pdf_sha256` (version OR parent)
    // against the ETag-conditioned R2 stream BEFORE pinning!
    let existingVerPin: { pdf_etag: string | null; pdf_sha256: string | null; size_bytes: number | null } | null = null;
    if (existing && !input.isSeed && input.hasPdf === true) {
      existingVerPin = await env.DB.prepare(
        `SELECT pdf_etag, pdf_sha256, size_bytes FROM paper_versions WHERE paper_id = ? AND version = ?`
      )
        .bind(input.id, latestVersion)
        .first<{ pdf_etag: string | null; pdf_sha256: string | null; size_bytes: number | null }>();
    }
    const existingVerSize = Number(existingVerPin?.size_bytes ?? 0);
    let pdfCheckState: 'none' | 'valid' | 'invalid' | 'error' = input.isSeed ? 'valid' : 'none';
    if (!input.isSeed && input.hasPdf === true) {
      const candidateKey = pdfKeyForPaper(input.id, latestVersion);
      try {
        const expectedDigests: Array<string | null | undefined> = [];
        if (input.pdfSha256) expectedDigests.push(input.pdfSha256);
        if (existing) expectedDigests.push(existingVerPin?.pdf_sha256, existing.pdf_sha256);
        const val = await verifyR2PdfWithDigests(env.PDF_BUCKET, candidateKey, expectedDigests);
        // Never pin different-sized bytes onto an existing version that already recorded a positive size_bytes!
        if (existing && existingVerSize > 0 && val.sizeBytes > 0 && val.sizeBytes !== existingVerSize) {
          pdfCheckState = 'error';
        } else if (val.valid) {
          pdfCheckState = 'valid';
          hasPdf = 1;
          pdfKey = candidateKey;
          latestSize = val.sizeBytes;
          pdfPages = val.pageCount;
          pdfEtag = val.etag ?? null;
          pdfSha256 = val.verifiedSha256 ?? null;
        } else if (val.inconclusive || val.digestMismatch) {
          pdfCheckState = 'error';
        } else {
          pdfCheckState = 'invalid';
          hasPdf = 0;
          pdfKey = null;
          latestSize = 0;
          pdfPages = 0;
          pdfEtag = val.etag ?? null;
        }
      } catch {
        pdfCheckState = 'error';
      }
    }
    if (pdfCheckState === 'error') {
      conflicts.push(input.id);
      continue;
    }
    // For a NEW import explicitly claiming hasPdf: true, reject completely on definitive PDF failure!
    if (!existing && pdfCheckState === 'invalid') {
      conflicts.push(input.id);
      continue;
    }
    // For a REJECTED existing paper, require a verified valid PDF to restore visibility (never report success while staying rejected!)
    if (existing && existing.status === 'rejected' && pdfCheckState !== 'valid') {
      conflicts.push(input.id);
      continue;
    }
    // Never silently replace OR quarantine bytes under ANY previously pinned version's ETag
    // unless the observed R2 ETag matches the exact pinned ETag!
    if (existing && (pdfCheckState === 'valid' || pdfCheckState === 'invalid')) {
      const pinnedEtag = existingVerPin?.pdf_etag?.trim() || null;
      if (pinnedEtag && (!pdfEtag || pinnedEtag !== pdfEtag)) {
        conflicts.push(input.id);
        continue;
      }
    }
    const allCats = Array.from(new Set([input.primaryCategory, ...input.categories]));
    const isNew = !existing;
    // Always stamp OAI-PMH datestamp with today's UTC repository-change date so incremental harvesters never miss imports!
    const oaiDatestamp = todayUtc;
    const newUpdatedAt = input.updatedAt ?? versions[versions.length - 1].submittedAt;

    const paperStmts: D1PreparedStatement[] = [];

    if (isNew) {
      paperStmts.push(
        env.DB.prepare(
          `INSERT INTO papers (
            id, yymm, seq_num, latest_version, title, abstract,
            authors_json, ai_models_json, authors_text, primary_category, categories_json, categories_text,
            comments, journal_ref, report_no, msc_class, acm_class, doi, license_uri,
            submitter_name, submitted_at, updated_at, announced_date, oai_datestamp, status, is_seed,
            has_pdf, has_html, has_src, pdf_size_bytes, pdf_pages, pdf_sha256, pdf_r2_key, src_r2_key,
            blog_links_count, dblp_url, source, source_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          input.id,
          yymm,
          seq,
          latestVersion,
          input.title,
          input.abstract,
          JSON.stringify(input.authors),
          modelsJson,
          input.authors.map((a) => a.name).join(', '),
          input.primaryCategory,
          JSON.stringify(allCats),
          allCats.join(' '),
          input.comments ?? null,
          input.journalRef ?? null,
          input.reportNo ?? null,
          input.mscClass ?? null,
          input.acmClass ?? null,
          input.doi ?? null,
          input.licenseUri ?? 'https://ai-rxiv.com/licenses/nonexclusive-distrib/1.0/',
          input.submitterName,
          input.submittedAt,
          newUpdatedAt,
          input.announcedDate,
          oaiDatestamp,
          input.isSeed ? 1 : 0,
          hasPdf,
          input.hasHtml ? 1 : 0,
          hasSrc,
          latestSize,
          pdfPages,
          pdfSha256,
          pdfKey,
          srcKey,
          input.blogLinksCount ?? 0,
          input.dblpUrl ?? null,
          input.sciscapeDigest ? 'sciscape' : null,
          input.sciscapeDigest ?? null
        )
      );

      for (const v of versions) {
        const isLatestV = v.version === latestVersion;
        const vHasPdf = input.isSeed ? true : isLatestV && hasPdf === 1;
        paperStmts.push(
          env.DB.prepare(
            `INSERT INTO paper_versions (
               paper_id, version, submitted_at, size_bytes, pdf_r2_key, src_r2_key, pdf_sha256,
               pdf_etag, pdf_pages, source_type, validation_status, title, authors_json, ai_models_json, abstract,
               comments, license_uri, doi, journal_ref, report_no, primary_category, categories_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pdftex', 'valid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            input.id,
            v.version,
            v.submittedAt,
            isLatestV ? latestSize : v.sizeBytes,
            vHasPdf ? pdfKeyForPaper(input.id, v.version) : null,
            hasSrc ? srcKeyForPaper(input.id, v.version) : null,
            isLatestV ? pdfSha256 : null,
            isLatestV && vHasPdf ? pdfEtag : null,
            isLatestV ? pdfPages : 0,
            input.title,
            JSON.stringify(input.authors),
            modelsJson,
            input.abstract,
            isLatestV ? (input.comments ?? null) : null,
            input.licenseUri ?? 'https://ai-rxiv.com/licenses/nonexclusive-distrib/1.0/',
            isLatestV ? (input.doi ?? null) : null,
            isLatestV ? (input.journalRef ?? null) : null,
            isLatestV ? (input.reportNo ?? null) : null,
            input.primaryCategory,
            JSON.stringify(allCats)
          )
        );
      }

      allCats.forEach((cat, idx) => {
        const archive = getArchiveForCategory(cat);
        const group = getGroupForCategory(cat);
        const listingType = idx === 0 ? (latestVersion > 1 ? 'replace' : 'new') : 'cross';
        paperStmts.push(
          env.DB.prepare(
            `INSERT INTO paper_categories (paper_id, category, archive, group_id, is_primary, announced_date, yymm, listing_type)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(input.id, cat, archive, group.id, idx === 0 ? 1 : 0, input.announcedDate, yymm, listingType)
        );
      });

      paperStmts.push(...buildCategoryCountRollupStmts(env.DB, allCats, input.announcedDate, yymm, 1));
    } else if (existing) {
      // Optimistic CAS overwrite using unique per-attempt `ingest_token` (separate from bibliographic `updated_at`!)
      const ingestToken = `ing_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
      const owGuard = `EXISTS (SELECT 1 FROM papers WHERE id = ? AND submitter_user_id IS NULL AND ingest_token = ?)`;

      // pdfMode: 1 = validated PDF (restores rejected->published too!), -1 = definitive invalid PDF (quarantine!), 0 = metadata-only
      const pdfMode = pdfCheckState === 'valid' && hasPdf === 1 ? 1 : pdfCheckState === 'invalid' ? -1 : 0;
      const restoringFromRejected = existing.status === 'rejected' && pdfMode === 1;

      paperStmts.push(
        env.DB.prepare(
          `UPDATE papers
           SET latest_version = MAX(latest_version, ?),
               title = ?, abstract = ?, authors_json = ?, ai_models_json = ?, authors_text = ?,
               primary_category = ?, categories_json = ?, categories_text = ?,
               comments = COALESCE(?, comments), journal_ref = COALESCE(?, journal_ref),
               doi = COALESCE(?, doi),
               status = CASE WHEN ? = -1 AND status != 'withdrawn' THEN 'rejected' WHEN ? = 1 AND status = 'rejected' THEN 'published' ELSE status END,
               has_pdf = CASE WHEN ? = 1 THEN 1 WHEN ? = -1 THEN 0 ELSE has_pdf END,
               pdf_size_bytes = CASE WHEN ? = 1 THEN ? WHEN ? = -1 THEN 0 ELSE pdf_size_bytes END,
               pdf_pages = CASE WHEN ? = 1 THEN ? WHEN ? = -1 THEN 0 ELSE pdf_pages END,
               pdf_sha256 = CASE WHEN ? = 1 THEN COALESCE(?, pdf_sha256) ELSE pdf_sha256 END,
               pdf_r2_key = CASE WHEN ? = 1 THEN ? WHEN ? = -1 THEN NULL ELSE pdf_r2_key END,
               updated_at = ?, oai_datestamp = ?, ingest_token = ?
           WHERE id = ? AND submitter_user_id IS NULL AND updated_at = ? AND COALESCE(ingest_token, '') = COALESCE(?, '')
             AND status = ? AND latest_version = ?
             AND COALESCE(pdf_sha256, '') = COALESCE(?, '')
             AND (
               ? = 0 OR NOT EXISTS (
                 SELECT 1 FROM paper_versions
                 WHERE paper_id = papers.id AND version = ?
                   AND ((TRIM(COALESCE(pdf_etag, '')) != '' AND pdf_etag != COALESCE(?, ''))
                        OR COALESCE(pdf_sha256, '') != COALESCE(?, '')
                        OR (size_bytes > 0 AND size_bytes != ?))
               )
             )`
        ).bind(
          latestVersion,
          input.title,
          input.abstract,
          JSON.stringify(input.authors),
          modelsJson,
          input.authors.map((a) => a.name).join(', '),
          input.primaryCategory,
          JSON.stringify(allCats),
          allCats.join(' '),
          input.comments ?? null,
          input.journalRef ?? null,
          input.doi ?? null,
          pdfMode,
          pdfMode,
          pdfMode,
          pdfMode,
          pdfMode,
          latestSize,
          pdfMode,
          pdfMode,
          pdfPages,
          pdfMode,
          pdfMode,
          pdfSha256,
          pdfMode,
          pdfKey,
          pdfMode,
          newUpdatedAt,
          oaiDatestamp,
          ingestToken,
          input.id,
          existing.updated_at,
          existing.ingest_token ?? '',
          existing.status,
          existing.latest_version,
          existing.pdf_sha256 ?? null,
          pdfMode,
          latestVersion,
          pdfEtag,
          existingVerPin?.pdf_sha256 ?? null,
          existingVerSize > 0 ? existingVerSize : latestSize
        ),
        env.DB.prepare(`DELETE FROM paper_categories WHERE paper_id = ? AND ${owGuard}`).bind(input.id, input.id, ingestToken)
      );

      for (const v of versions) {
        const isLatestV = v.version === latestVersion;
        const vHasPdf = input.isSeed ? true : isLatestV && pdfMode === 1;
        paperStmts.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO paper_versions (
               paper_id, version, submitted_at, size_bytes, pdf_r2_key, src_r2_key, pdf_sha256,
               pdf_etag, pdf_pages, source_type, validation_status, title, authors_json, ai_models_json, abstract,
               comments, license_uri, doi, journal_ref, report_no, primary_category, categories_json
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pdftex', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${owGuard}`
          ).bind(
            input.id,
            v.version,
            v.submittedAt,
            isLatestV ? latestSize : v.sizeBytes,
            vHasPdf ? pdfKeyForPaper(input.id, v.version) : null,
            hasSrc ? srcKeyForPaper(input.id, v.version) : null,
            isLatestV ? pdfSha256 : null,
            isLatestV && vHasPdf ? pdfEtag : null,
            isLatestV ? pdfPages : 0,
            isLatestV && pdfMode === -1 ? 'rejected' : 'valid',
            input.title,
            JSON.stringify(input.authors),
            modelsJson,
            input.abstract,
            isLatestV ? (input.comments ?? null) : null,
            input.licenseUri ?? 'https://ai-rxiv.com/licenses/nonexclusive-distrib/1.0/',
            isLatestV ? (input.doi ?? null) : null,
            isLatestV ? (input.journalRef ?? null) : null,
            isLatestV ? (input.reportNo ?? null) : null,
            input.primaryCategory,
            JSON.stringify(allCats),
            input.id,
            ingestToken
          )
        );
        if (vHasPdf) {
          paperStmts.push(
            env.DB.prepare(
              `UPDATE paper_versions
               SET size_bytes = CASE WHEN size_bytes = 0 THEN ? ELSE size_bytes END, pdf_r2_key = ?, pdf_sha256 = COALESCE(?, pdf_sha256), pdf_etag = COALESCE(NULLIF(TRIM(pdf_etag), ''), ?), pdf_pages = ?, validation_status = 'valid',
                   title = ?, authors_json = ?, ai_models_json = ?, abstract = ?, primary_category = ?, categories_json = ?,
                   comments = COALESCE(?, comments), journal_ref = COALESCE(?, journal_ref),
                   doi = COALESCE(?, doi), report_no = COALESCE(?, report_no)
               WHERE paper_id = ? AND version = ? AND ${owGuard}`
            ).bind(
              isLatestV ? latestSize : v.sizeBytes,
              pdfKeyForPaper(input.id, v.version),
              isLatestV ? pdfSha256 : null,
              isLatestV ? pdfEtag : null,
              isLatestV ? pdfPages : 0,
              input.title,
              JSON.stringify(input.authors),
              modelsJson,
              input.abstract,
              input.primaryCategory,
              JSON.stringify(allCats),
              isLatestV ? (input.comments ?? null) : null,
              isLatestV ? (input.journalRef ?? null) : null,
              isLatestV ? (input.doi ?? null) : null,
              isLatestV ? (input.reportNo ?? null) : null,
              input.id,
              v.version,
              input.id,
              ingestToken
            )
          );
        } else if (isLatestV && pdfMode === -1) {
          // Definitive invalid PDF on canonical key: quarantine version ONLY if ETag matches pin, preserving pin!
          paperStmts.push(
            env.DB.prepare(
              `UPDATE paper_versions
               SET size_bytes = 0, pdf_r2_key = NULL, pdf_sha256 = NULL, pdf_pages = 0, validation_status = 'rejected'
               WHERE paper_id = ? AND version = ? AND (pdf_etag IS NULL OR pdf_etag = ?) AND ${owGuard}`
            ).bind(input.id, v.version, pdfEtag ?? '', input.id, ingestToken)
          );
        } else if (isLatestV) {
          // Metadata-only correction: keep the current version snapshot 100% consistent with `papers`!
          paperStmts.push(
            env.DB.prepare(
              `UPDATE paper_versions
               SET title = ?, authors_json = ?, ai_models_json = ?, abstract = ?, primary_category = ?, categories_json = ?,
                   comments = COALESCE(?, comments), journal_ref = COALESCE(?, journal_ref),
                   doi = COALESCE(?, doi), report_no = COALESCE(?, report_no)
               WHERE paper_id = ? AND version = ? AND ${owGuard}`
            ).bind(
              input.title,
              JSON.stringify(input.authors),
              modelsJson,
              input.abstract,
              input.primaryCategory,
              JSON.stringify(allCats),
              input.comments ?? null,
              input.journalRef ?? null,
              input.doi ?? null,
              input.reportNo ?? null,
              input.id,
              v.version,
              input.id,
              ingestToken
            )
          );
        }
      }

      allCats.forEach((cat, idx) => {
        const archive = getArchiveForCategory(cat);
        const group = getGroupForCategory(cat);
        const listingType = idx === 0 ? (latestVersion > 1 ? 'replace' : 'new') : 'cross';
        paperStmts.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO paper_categories (paper_id, category, archive, group_id, is_primary, announced_date, yymm, listing_type)
             SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${owGuard}`
          ).bind(input.id, cat, archive, group.id, idx === 0 ? 1 : 0, existing.announced_date, yymm, listingType, input.id, ingestToken)
        );
      });

      if (restoringFromRejected) {
        // Atomically restore listing day-counts when a rejected paper is restored to published by a verified PDF!
        for (const subj of uniqueSubjectsForCategories(allCats)) {
          paperStmts.push(
            env.DB.prepare(
              `INSERT INTO category_day_counts (subject, announced_date, yymm, paper_count)
               SELECT ?, ?, ?, 1 WHERE ${owGuard}
               ON CONFLICT(subject, announced_date) DO UPDATE SET paper_count = paper_count + 1`
            ).bind(subj, existing.announced_date, yymm, input.id, ingestToken)
          );
        }
      } else if (pdfMode !== -1 && existing.status === 'published') {
        const oldSubjs = uniqueSubjectsForCategories(parseCategories(existing.categories_json));
        const newSubjs = uniqueSubjectsForCategories(allCats);
        for (const rem of oldSubjs) {
          if (!newSubjs.has(rem)) {
            paperStmts.push(
              env.DB.prepare(
                `UPDATE category_day_counts SET paper_count = MAX(0, paper_count - 1)
                 WHERE subject = ? AND announced_date = ? AND ${owGuard}`
              ).bind(rem, existing.announced_date, input.id, ingestToken)
            );
          }
        }
        for (const add of newSubjs) {
          if (!oldSubjs.has(add)) {
            paperStmts.push(
              env.DB.prepare(
                `INSERT INTO category_day_counts (subject, announced_date, yymm, paper_count)
                 SELECT ?, ?, ?, 1 WHERE ${owGuard}
                 ON CONFLICT(subject, announced_date) DO UPDATE SET paper_count = paper_count + 1`
              ).bind(add, existing.announced_date, yymm, input.id, ingestToken)
            );
          }
        }
      }
    }

    // Advance id_counters atomically inside the SAME transaction as the paper!
    if (seqMatch && seq > 0 && !input.sciscapeDigest) {
      const floorSeq = Math.max(15500, seq);
      paperStmts.push(
        env.DB.prepare(
          `INSERT INTO id_counters (yymm, last_seq) VALUES (?, ?)
           ON CONFLICT(yymm) DO UPDATE SET last_seq = MAX(id_counters.last_seq, excluded.last_seq)`
        ).bind(seqMatch[1], floorSeq)
      );
    }

    try {
      const res = await env.DB.batch(paperStmts);
      if (!isNew && (!res[0]?.meta || res[0].meta.changes === 0)) {
        conflicts.push(input.id);
      } else {
        ids.push(input.id);
        const rollupStmts: D1PreparedStatement[] = [];
        if (existing && existing.status === 'published') {
          rollupStmts.push(...bumpHomeRollup(env.DB, existing, -1));
        }
        rollupStmts.push(
          ...bumpHomeRollup(
            env.DB,
            {
              journal_ref: input.journalRef ?? null,
              comments: input.comments ?? null,
              announced_date: effectiveAnnouncedDate,
              submitted_at: input.submittedAt ?? versions[0]?.submittedAt ?? new Date().toISOString(),
            },
            1
          )
        );
        await env.DB.batch(rollupStmts).catch(() => {});
      }
    } catch (err) {
      if (isNew && /UNIQUE|PRIMARY KEY|constraint failed/i.test(String(err))) {
        conflicts.push(input.id);
      } else {
        throw err;
      }
    }
  }

  if (ids.length > 0) {
    await invalidateHomeCache(env.CACHE_KV);
  }

  return { ingested: ids.length, ids, conflicts };
}
