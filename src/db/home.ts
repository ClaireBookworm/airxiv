import type { PaperRow } from '../types';
import { getPopulatedCategoryCounts } from './papers';
import { parseAuthors } from '../lib/format';
import { AGENT_REGISTRY, resolveAgent, resolveSource, SOURCE_REGISTRY } from '../lib/provenance';
import { CATEGORY_MAP } from '../lib/taxonomy';

export interface HomePaper {
  id: string;
  title: string;
  authors: string[];
  firstAuthor: string;
  agent: string | null;
  source: string | null;
  primaryCategory: string;
  abstract: string;
  announcedDate: string;
  submittedAt: string;
  hasPdf: boolean;
}

export interface HomeData {
  asOf: string;
  total: number;
  byCategory: Map<string, number>;
  populatedCategories: number;
  latest: HomePaper[];
  week: number;
  lastAccessionAt: string | null;
  agents: Array<{ slug: string; name: string; developer: string; n: number; first: string; last: string }>;
  unregistered: number;
  sources: Array<{ slug: string; name: string; n: number }>;
}

interface HomeCoreCache {
  complete?: boolean;
  asOf: string;
  latest: HomePaper[];
  week: number;
  lastAccessionAt: string | null;
  agents: Array<{ slug: string; name: string; developer: string; n: number; first: string; last: string }>;
  unregistered: number;
  sources: Array<{ slug: string; name: string; n: number }>;
}

export const HOME_CORE_CACHE_KEY = 'home:v1';

export async function invalidateHomeCache(cacheKv?: KVNamespace): Promise<void> {
  if (!cacheKv) return;
  await Promise.all([
    cacheKv.delete(HOME_CORE_CACHE_KEY).catch(() => {}),
    cacheKv.delete('home_cat_counts_v1').catch(() => {}),
  ]);
}

const AGENT_BY_SLUG = new Map(AGENT_REGISTRY.map((a) => [a.slug, a]));
const SOURCE_BY_SLUG = new Map(SOURCE_REGISTRY.map((s) => [s.slug, s]));

export function bumpHomeRollup(
  db: D1Database,
  paper: Pick<PaperRow, 'authors_json' | 'journal_ref' | 'comments' | 'announced_date' | 'submitted_at'>,
  delta: 1 | -1
): D1PreparedStatement[] {
  const authors = parseAuthors(paper.authors_json);
  const firstAuthor = authors[0]?.name;
  const agent = resolveAgent(firstAuthor);
  const source = resolveSource(paper.journal_ref, paper.comments);
  const d = (paper.announced_date || paper.submitted_at || new Date().toISOString()).slice(0, 10);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO home_rollup (kind,key,n,first_date,last_date) VALUES ('day', ?, ?, ?, ?)
         ON CONFLICT(kind,key) DO UPDATE SET n = n + excluded.n`
      )
      .bind(d, delta, d, d),
  ];

  if (agent) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO home_rollup (kind,key,n,first_date,last_date) VALUES ('agent', ?, ?, ?, ?)
           ON CONFLICT(kind,key) DO UPDATE SET n = n + excluded.n,
             first_date = MIN(first_date, excluded.first_date),
             last_date = MAX(last_date, excluded.last_date)`
        )
        .bind(agent.slug, delta, d, d)
    );
  } else {
    stmts.push(
      db
        .prepare(
          `INSERT INTO home_rollup (kind,key,n) VALUES ('meta','unregistered', ?)
           ON CONFLICT(kind,key) DO UPDATE SET n = n + excluded.n`
        )
        .bind(delta)
    );
  }

  if (source) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO home_rollup (kind,key,n,first_date,last_date) VALUES ('source', ?, ?, ?, ?)
           ON CONFLICT(kind,key) DO UPDATE SET n = n + excluded.n,
             first_date = MIN(first_date, excluded.first_date),
             last_date = MAX(last_date, excluded.last_date)`
        )
        .bind(source.slug, delta, d, d)
    );
  }

  if (delta === 1 && paper.submitted_at) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO home_rollup (kind,key,n,last_date) VALUES ('meta','last_accession', 0, ?)
           ON CONFLICT(kind,key) DO UPDATE SET last_date = MAX(last_date, excluded.last_date)`
        )
        .bind(paper.submitted_at)
    );
  }

  return stmts;
}

function mapPaperToHomePaper(p: PaperRow): HomePaper {
  const parsedAuthors = parseAuthors(p.authors_json).map((a) => a.name);
  const firstAuthor = parsedAuthors[0] ?? '';
  const agent = resolveAgent(firstAuthor)?.name ?? null;
  const source = resolveSource(p.journal_ref, p.comments)?.name ?? null;
  return {
    id: p.id,
    title: p.title,
    authors: parsedAuthors,
    firstAuthor,
    agent,
    source,
    primaryCategory: p.primary_category,
    abstract: p.abstract.length > 600 ? p.abstract.slice(0, 600) : p.abstract,
    announcedDate: p.announced_date,
    submittedAt: p.submitted_at,
    hasPdf: p.has_pdf === 1 && p.status !== 'withdrawn',
  };
}

async function buildHomeCore(db: D1Database): Promise<HomeCoreCache> {
  const asOf = new Date().toISOString();
  const weekCutoff = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  let agentRows: Array<{ key: string; n: number; first_date: string | null; last_date: string | null }> = [];
  let sourceRows: Array<{ key: string; n: number }> = [];
  let week = 0;
  let metaRows: Array<{ key: string; n: number; last_date: string | null }> = [];
  let latestRows: PaperRow[] = [];

  const batchRes = await db
    .batch([
      db.prepare(`SELECT key, n, first_date, last_date FROM home_rollup WHERE kind = 'agent' AND n > 0`),
      db.prepare(`SELECT key, n FROM home_rollup WHERE kind = 'source' AND n > 0`),
      db.prepare(`SELECT COALESCE(SUM(n), 0) AS n FROM home_rollup WHERE kind = 'day' AND key >= ?`).bind(weekCutoff),
      db.prepare(`SELECT key, n, last_date FROM home_rollup WHERE kind = 'meta'`),
      db.prepare(
        `SELECT * FROM papers
         WHERE status = 'published'
         ORDER BY announced_date DESC, id DESC
         LIMIT 12`
      ),
    ])
    .catch(async (err) => {
      console.error('[home_rollup query failed]', err);
      const fallback = await db
        .prepare(
          `SELECT * FROM papers
           WHERE status = 'published'
           ORDER BY announced_date DESC, id DESC
           LIMIT 12`
        )
        .all<PaperRow>()
        .catch(() => ({ results: [] as PaperRow[] }));
      latestRows = fallback.results ?? [];
      return null;
    });

  const complete = Boolean(batchRes && batchRes.length === 5);
  if (batchRes && batchRes.length === 5) {
    agentRows = (batchRes[0].results as typeof agentRows) ?? [];
    sourceRows = (batchRes[1].results as typeof sourceRows) ?? [];
    const weekRow = (batchRes[2].results as Array<{ n: number }> | undefined)?.[0];
    week = Math.max(0, Number(weekRow?.n ?? 0));
    metaRows = (batchRes[3].results as typeof metaRows) ?? [];
    latestRows = (batchRes[4].results as PaperRow[]) ?? [];
  }

  const agents = agentRows
    .map((r) => {
      const entry = AGENT_BY_SLUG.get(r.key);
      const count = Number(r.n ?? 0);
      if (!entry || count <= 0) return null;
      return {
        slug: entry.slug,
        name: entry.name,
        developer: entry.developer,
        n: count,
        first: r.first_date ?? '',
        last: r.last_date ?? '',
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));

  const sources = sourceRows
    .map((r) => {
      const entry = SOURCE_BY_SLUG.get(r.key);
      const count = Number(r.n ?? 0);
      if (!entry || count <= 0) return null;
      return {
        slug: entry.slug,
        name: entry.name,
        n: count,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));

  let lastAccessionAt: string | null = null;
  let unregistered = 0;
  for (const m of metaRows) {
    if (m.key === 'last_accession' && m.last_date) {
      lastAccessionAt = m.last_date;
    } else if (m.key === 'unregistered') {
      unregistered = Math.max(0, Number(m.n ?? 0));
    }
  }

  const latest = latestRows.map(mapPaperToHomePaper);

  return {
    complete,
    asOf,
    latest,
    week,
    lastAccessionAt,
    agents,
    unregistered,
    sources,
  };
}

export async function getHomeData(db: D1Database, cacheKv?: KVNamespace): Promise<HomeData> {
  const [counts, cachedCore] = await Promise.all([
    getPopulatedCategoryCounts(db, cacheKv),
    cacheKv
      ? cacheKv
          .get(HOME_CORE_CACHE_KEY, 'json')
          .then((v) => v as HomeCoreCache | null)
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  let core = cachedCore;
  if (!core || typeof core.asOf !== 'string' || !Array.isArray(core.latest)) {
    core = await buildHomeCore(db);
    if (cacheKv && core.complete !== false) {
      await cacheKv
        .put(HOME_CORE_CACHE_KEY, JSON.stringify(core), { expirationTtl: 60 })
        .catch(() => {});
    }
  }

  let populatedCategories = 0;
  for (const [key, count] of counts.byCategory.entries()) {
    if (count >= 1 && CATEGORY_MAP.has(key)) {
      populatedCategories++;
    }
  }

  return {
    asOf: core.asOf,
    total: counts.total,
    byCategory: counts.byCategory,
    populatedCategories,
    latest: core.latest,
    week: core.week,
    lastAccessionAt: core.lastAccessionAt,
    agents: core.agents,
    unregistered: core.unregistered,
    sources: core.sources,
  };
}
