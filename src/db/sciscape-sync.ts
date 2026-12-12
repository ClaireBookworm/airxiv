import type { Env } from '../types';
import { disclosedModels } from '../lib/sciscape-disclosure.ts';
import { CATEGORY_MAP } from '../lib/taxonomy';
import { stripXmlControlChars } from '../lib/format';
import { allocateNextArxivId, ingestPaperBatch } from './papers';

const catalog = 'https://sciscape.io/api/catalog/publications';
const fields = 'id,accepted_at,categories,revoked';
const digest = /^[a-f0-9]{64}$/;
const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const excluded = new Set(['sciscape:campaign', 'sci-campaign:charter', 'sciscape:workflow', 'sciscape:landscape-submission']);

type Account = { type: string; id: string };
type Entry = {
  id: string; accepted_at: string; revoked: boolean;
  categories: { scheme: string; code: string }[];
  descriptors?: string[]; title?: string; abstract?: string; keywords?: string[];
  admission_accounts?: Account[];
  publisher_names?: { account: Account; name: string }[];
};
type Cursor = { recent_time: string; recent_id: string; scan_day: string; scan_id: string; completed: string };
type Request = (url: string, init: RequestInit) => Promise<Response>;

async function page(request: Request, params: Record<string, string>): Promise<Entry[]> {
  const query = new URLSearchParams({ select: fields, limit: '250', ...params });
  const res = await request(catalog + '?' + query, { redirect: 'manual', signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`SciScape catalog returned ${res.status}`);
  const rows = await res.json<Entry[]>();
  if (!Array.isArray(rows) || rows.length > Number(query.get('limit')) || rows.some(r =>
    typeof r?.id !== 'string' || !digest.test(r.id) || !iso.test(r.accepted_at) ||
    !Number.isFinite(Date.parse(r.accepted_at)) || typeof r.revoked !== 'boolean' ||
    !Array.isArray(r.categories) || r.categories.some(c => typeof c?.scheme !== 'string' || typeof c.code !== 'string')
  )) throw new Error('Invalid SciScape catalog page');
  return rows;
}

function classification(row: Entry) {
  if (row.revoked) return 'revoked';
  if (row.categories.some(c => excluded.has(c.scheme + ':' + c.code))) return 'excluded';
  return 'pending';
}

function text(value: unknown, limit: number) {
  return typeof value === 'string' ? stripXmlControlChars(value.slice(0, limit)).trim() : '';
}

// Publisher names must be bound to an admission account. Never manufacture a
// byline from a username, a current account, an agent tool or the paper title.
export function publication(row: Entry) {
  const title = text(row.title, 500);
  const abstract = text(row.abstract, 10000);
  if (!title || !abstract || classification(row) !== 'pending') return null;
  const accounts = Array.isArray(row.admission_accounts) ? row.admission_accounts : [];
  const names = (Array.isArray(row.publisher_names) ? row.publisher_names : []).flatMap(p => {
    const a = p?.account;
    const name = text(p?.name, 160);
    return name && a?.id && a.type && accounts.some(b => b?.type === a.type && b.id === a.id) ? [name] : [];
  });
  const categories = [...new Set(row.categories.filter(c => c.scheme === 'arxiv' && CATEGORY_MAP.has(c.code))
    .map(c => c.code))].slice(0, 10);
  if (!categories.length) categories.push('unclassified');
  const submittedAt = new Date(row.accepted_at).toISOString();
  return {
    sciscapeDigest: row.id, aiModels: [] as string[], title, abstract, categories, primaryCategory: categories[0],
    authors: [...new Set(names)].map(name => ({ name })), submitterName: 'SciScape',
    submittedAt, announcedDate: submittedAt.slice(0, 10), licenseUri: '',
    journalRef: `SciScape Research Catalog (${row.id.slice(0, 12)})`,
    comments: Array.isArray(row.keywords) ? text(row.keywords.map(k => text(k, 100)).filter(Boolean).join(', '), 500) || null : null,
  };
}

// Persist the page and cursor together. The recent stream uses exact Postgres
// timestamps and an ID tie-breaker. A separate daily sweep catches late commits.
async function discover(db: D1Database, request: Request, c: Cursor, token: string, today: string, sweep: boolean) {
  if (sweep && c.completed === today) return;
  const day = sweep && c.scan_id ? c.scan_day : today;
  const rows = await page(request, sweep
    ? { order: 'id.asc', ...(c.scan_id && { id: 'gt.' + c.scan_id }) }
    : { order: 'accepted_at.asc,id.asc', ...(c.recent_id
      ? { or: `(accepted_at.gt.${c.recent_time},and(accepted_at.eq.${c.recent_time},id.gt.${c.recent_id}))` }
      : { accepted_at: 'gte.' + c.recent_time }) });
  const last = rows.at(-1);
  if (!last) {
    // An empty continuation terminates the sweep even if the server caps page size.
    if (!sweep || !c.scan_id) return;
    await db.batch([
      db.prepare(`UPDATE sciscape_catalog SET state='missing',retry_after=0
        WHERE seen<? AND state IN ('imported','pending') AND EXISTS (SELECT 1 FROM sciscape_sync WHERE lease=?)`)
        .bind(day, token),
      db.prepare("UPDATE sciscape_sync SET completed=?,scan_id='' WHERE lease=?").bind(day, token),
    ]);
    return;
  }
  const records = rows.map(row => [row.id, row.accepted_at, classification(row)]);
  await db.batch([
    db.prepare(`INSERT INTO sciscape_catalog(digest,accepted_at,seen,state)
      SELECT value->>0,value->>1,?,value->>2 FROM json_each(?)
      WHERE EXISTS (SELECT 1 FROM sciscape_sync WHERE lease=?)
      ON CONFLICT(digest) DO UPDATE SET seen=max(seen,excluded.seen),accepted_at=excluded.accepted_at,
        state=CASE
          WHEN excluded.state!='pending' THEN excluded.state
          WHEN state IN ('blocked','revoked') AND EXISTS (SELECT 1 FROM papers
            WHERE source='sciscape' AND source_id=excluded.digest AND status='rejected') THEN state
          WHEN EXISTS (SELECT 1 FROM papers WHERE source='sciscape' AND source_id=excluded.digest) THEN 'imported'
          WHEN state='review' THEN state ELSE 'pending' END`)
      .bind(day, JSON.stringify(records), token),
    sweep
      ? db.prepare('UPDATE sciscape_sync SET scan_day=?,scan_id=? WHERE lease=?').bind(day, last.id, token)
      : db.prepare('UPDATE sciscape_sync SET recent_time=?,recent_id=? WHERE lease=?').bind(last.accepted_at, last.id, token),
  ]);
}

async function importPending(env: Env, request: Request) {
  const db = env.DB;
  // Repair a crash after paper insertion but before the batch acknowledgement.
  await db.prepare(`UPDATE sciscape_catalog SET state='imported' WHERE state='pending'
    AND EXISTS (SELECT 1 FROM papers WHERE source='sciscape' AND source_id=digest)`).run();
  const { results } = await db.prepare(`SELECT digest FROM sciscape_catalog WHERE state='pending'
    AND retry_after<=unixepoch() ORDER BY accepted_at DESC,digest LIMIT 20`).all<{ digest: string }>();
  if (!results.length) return;
  const ids = results.map(r => r.digest);
  const details = await page(request, {
    select: fields + ',title,abstract,keywords,admission_accounts,publisher_names,descriptors',
    id: 'in.(' + ids.join(',') + ')', limit: String(ids.length),
  });
  const entries = new Map(details.map(r => [r.id, r]));
  const papers = [];
  const updates: D1PreparedStatement[] = [];
  for (const id of ids) {
    const row = entries.get(id);
    if (!row) {
      updates.push(db.prepare('UPDATE sciscape_catalog SET retry_after=unixepoch()+3600 WHERE digest=?').bind(id));
      continue;
    }
    const item = publication(row);
    if (!item) {
      const state = classification(row);
      updates.push(db.prepare('UPDATE sciscape_catalog SET state=? WHERE digest=?').bind(state === 'pending' ? 'review' : state, id));
      continue;
    }
    const next = await allocateNextArxivId(db, new Date(item.submittedAt));
    papers.push({ ...item, id: next.id });
  }
  if (papers.length) {
    // Bound parallel requests to the publishers' archives.
    for (let i = 0; i < papers.length; i += 4) {
      await Promise.all(papers.slice(i, i + 4).map(async paper => {
        paper.aiModels = await disclosedModels(paper.sciscapeDigest, entries.get(paper.sciscapeDigest)?.descriptors, request);
      }));
    }
    await ingestPaperBatch(env, papers); // insert-only, unique source pair protects retries
    updates.push(db.prepare(`UPDATE sciscape_catalog SET state='imported'
      WHERE digest IN (SELECT value FROM json_each(?))
        AND EXISTS (SELECT 1 FROM papers WHERE source='sciscape' AND source_id=digest)`)
      .bind(JSON.stringify(papers.map(p => p.sciscapeDigest))));
  }
  if (updates.length) await db.batch(updates);
}

// A missing catalog entry alone is never grounds to remove a paper.
async function checkMissing(db: D1Database, request: Request) {
  const { results } = await db.prepare(`SELECT digest FROM sciscape_catalog
    WHERE state='missing' AND retry_after<=unixepoch() LIMIT 5`).all<{ digest: string }>();
  for (const { digest: id } of results) {
    const res = await request('https://sciscape.io/p/' + id, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    await res.body?.cancel();
    await db.prepare(`UPDATE sciscape_catalog SET state=?,retry_after=unixepoch()+86400
      WHERE digest=? AND state='missing'`).bind(res.status === 410 ? 'blocked' : 'missing', id).run();
  }
}

export async function syncSciScape(env: Env, request: Request = fetch, now = new Date()) {
  const db = env.DB;
  const token = crypto.randomUUID();
  const c = await db.prepare(`UPDATE sciscape_sync SET lease=?,expires=unixepoch()+180
    WHERE id=1 AND expires<=unixepoch() RETURNING *`).bind(token).first<Cursor>();
  if (!c) return;
  try {
    const day = now.toISOString().slice(0, 10);
    const scans = await Promise.allSettled([false, true].map(sweep => discover(db, request, c, token, day, sweep)));
    await importPending(env, request);
    await checkMissing(db, request);
    for (const result of scans) if (result.status === 'rejected') throw result.reason;
  } finally {
    await db.prepare('UPDATE sciscape_sync SET lease=NULL,expires=0 WHERE lease=?').bind(token).run();
  }
}
