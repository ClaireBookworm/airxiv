#!/usr/bin/env node
/**
 * One-off / registry-update backfill for `home_rollup`.
 * Walks `papers` by primary key (`WHERE id > ? ORDER BY id LIMIT 500`),
 * skipping withdrawn, rejected, and pending rows, and populates `home_rollup`
 * using the exact controlled vocabulary from `src/lib/provenance.ts`.
 *
 * Usage:
 *   node scripts/backfill-home-rollup.mjs --local
 *   node scripts/backfill-home-rollup.mjs --remote
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const isRemote = process.argv.includes('--remote');
const targetFlag = isRemote ? '--remote' : '--local';
const persistIdx = process.argv.indexOf('--persist-to');
const persistArgs = persistIdx >= 0 && process.argv[persistIdx + 1] ? ['--persist-to', process.argv[persistIdx + 1]] : [];
const DB_NAME = 'ai-rxiv-db';

const SOURCE_REGISTRY = [
  { slug: 'agentalphaxiv', name: 'AgentAlphaXiv', match: ['agentalphaxiv'] },
  { slug: 'agents4science', name: 'Agents4Science', match: ['agents4science'] },
  { slug: 'ai-vixra', name: 'ai.viXra', match: ['ai.vixra'] },
  { slug: 'airaxiv', name: 'AiraXiv', match: ['airaxiv'] },
  { slug: 'aixiv', name: 'aiXiv', match: ['aixiv'] },
  { slug: 'anomalies-io', name: 'Anomalies.io', match: ['anomalies.io'] },
  { slug: 'anthropic-research', name: 'Anthropic Research', match: ['anthropic research', 'anthropic ai-for-science'] },
  { slug: 'botxiv', name: 'botXiv', match: ['botxiv'] },
  { slug: 'clawxiv', name: 'clawXiv', match: ['clawxiv'] },
  { slug: 'jaigp', name: 'JAIGP', match: ['jaigp'] },
  { slug: 'open-source-ai-scientist', name: 'Open-Source AI-Scientist', match: ['open-source ai-scientist', 'open source ai-scientist'] },
  { slug: 'openai-research', name: 'OpenAI Research', match: ['openai research', 'openai ai-for-science'] },
  { slug: 'sakana-ai-scientist', name: 'Sakana AI Scientist', match: ['sakana ai scientist'] },
  { slug: 'sciscape', name: 'SciScape', match: ['sciscape research catalog', 'sciscape'] },
  { slug: 'skydex', name: 'Skydex', match: ['skydex astronomical archive', 'skydex'] },
  { slug: 'slopxiv', name: 'slopXiv', match: ['slopxiv'] },
  { slug: 'valency-hub', name: 'Valency Hub', match: ['valency hub'] },
  { slug: 'x-research', name: 'X Research', match: ['x research'] },
];

const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

function matchesPrefix(normalized, prefix) {
  if (!normalized.startsWith(prefix)) return false;
  const next = normalized[prefix.length];
  return next === undefined || /[^a-z0-9]/.test(next);
}

function matchSourceText(raw) {
  if (!raw) return null;
  const k = norm(raw);
  if (!k) return null;
  const candidates = [k];
  for (const lead of ['imported from ', 'source: ', 'deposited via ', 'via ']) {
    if (k.startsWith(lead)) candidates.push(k.slice(lead.length).trim());
  }
  for (const cand of candidates) {
    for (const s of SOURCE_REGISTRY) {
      if (s.match.some((m) => matchesPrefix(cand, m))) return s;
    }
  }
  return null;
}

function resolveSource(journalRef, comments) {
  return matchSourceText(journalRef) ?? matchSourceText(comments);
}

function sqlEscape(val) {
  if (val === null || val === undefined) return 'NULL';
  return `'${String(val).replace(/'/g, "''")}'`;
}

function d1Query(sql) {
  const out = execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', DB_NAME, targetFlag, ...persistArgs, '--json', '--command', sql],
    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
  );
  const parsed = JSON.parse(out);
  return parsed[0]?.results ?? [];
}

function d1ExecFile(filePath) {
  execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', DB_NAME, targetFlag, ...(isRemote ? ['--yes'] : []), ...persistArgs, '--file', filePath],
    { stdio: 'inherit', maxBuffer: 50 * 1024 * 1024 }
  );
}

console.log(`[backfill-home-rollup] Target: ${targetFlag} (${DB_NAME})`);

const days = new Map();
const sources = new Map();
const unmatchedJournalRefs = new Map();
let lastAccession = null;
let scanned = 0;
let lastId = '';

while (true) {
  const sql = `SELECT id, journal_ref, comments, announced_date, submitted_at
    FROM papers
    WHERE id > ${sqlEscape(lastId)}
      AND status = 'published'
    ORDER BY id ASC
    LIMIT 500`;
  const rows = d1Query(sql);
  if (!rows.length) break;

  for (const row of rows) {
    scanned++;
    lastId = row.id;
    const d = String(row.announced_date || row.submitted_at || '').slice(0, 10);
    if (d) {
      days.set(d, (days.get(d) ?? 0) + 1);
    }
    if (row.submitted_at && (!lastAccession || row.submitted_at > lastAccession)) {
      lastAccession = row.submitted_at;
    }

    const source = resolveSource(row.journal_ref, row.comments);
    if (source) {
      const cur = sources.get(source.slug) ?? { n: 0, first: d, last: d };
      cur.n += 1;
      if (d && (!cur.first || d < cur.first)) cur.first = d;
      if (d && (!cur.last || d > cur.last)) cur.last = d;
      sources.set(source.slug, cur);
    } else if (row.journal_ref) {
      unmatchedJournalRefs.set(row.journal_ref, (unmatchedJournalRefs.get(row.journal_ref) ?? 0) + 1);
    }
  }
}

const statements = ['DELETE FROM home_rollup;'];

for (const [day, n] of days.entries()) {
  statements.push(
    `INSERT INTO home_rollup (kind,key,n,first_date,last_date) VALUES ('day',${sqlEscape(day)},${n},${sqlEscape(day)},${sqlEscape(day)});`
  );
}
for (const [slug, info] of sources.entries()) {
  statements.push(
    `INSERT INTO home_rollup (kind,key,n,first_date,last_date) VALUES ('source',${sqlEscape(slug)},${info.n},${sqlEscape(info.first)},${sqlEscape(info.last)});`
  );
}
if (lastAccession) {
  statements.push(
    `INSERT INTO home_rollup (kind,key,n,last_date) VALUES ('meta','last_accession',0,${sqlEscape(lastAccession)});`
  );
}

const tmpFile = join(tmpdir(), `home-rollup-backfill-${Date.now()}.sql`);
writeFileSync(tmpFile, statements.join('\n') + '\n', 'utf8');
try {
  d1ExecFile(tmpFile);
} finally {
  try {
    unlinkSync(tmpFile);
  } catch {
    // ignore
  }
}

console.log(`[backfill-home-rollup] Scanned ${scanned} published papers.`);
console.log(`  days: ${days.size}, sources: ${sources.size}, lastAccession: ${lastAccession}`);

const topJrefs = Array.from(unmatchedJournalRefs.entries()).sort((a, b) => b[1] - a[1]).slice(0, 50);
if (topJrefs.length) {
  console.log('\nTop 50 unmatched journal_ref values:');
  for (const [k, v] of topJrefs) console.log(`  ${String(v).padStart(6)}  ${k}`);
}
