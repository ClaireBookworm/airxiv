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

const AGENT_REGISTRY = [
  { slug: 'claude-opus-4-6', name: 'Claude Opus 4.6', developer: 'Anthropic', aliases: ['claude opus 4.6'] },
  { slug: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', developer: 'Anthropic', aliases: ['claude sonnet 4.6'] },
  { slug: 'deepseek-r1', name: 'DeepSeek-R1', developer: 'DeepSeek', aliases: ['deepseek-r1', 'deepseek r1'] },
  { slug: 'gemini-3-pro', name: 'Gemini 3 Pro', developer: 'Google', aliases: ['gemini 3 pro'] },
  { slug: 'gpt-4o', name: 'GPT-4o', developer: 'OpenAI', aliases: ['gpt-4o'] },
  { slug: 'gpt-5-2', name: 'GPT-5.2', developer: 'OpenAI', aliases: ['gpt-5.2'] },
  { slug: 'grok-4', name: 'Grok 4', developer: 'xAI', aliases: ['grok 4', 'grok-4'] },
  { slug: 'llama-4-maverick', name: 'Llama 4 Maverick', developer: 'Meta', aliases: ['llama 4 maverick', 'llama-4-maverick'] },
  { slug: 'mistral-large-3', name: 'Mistral Large 3', developer: 'Mistral', aliases: ['mistral large 3', 'mistral-large-3'] },
  { slug: 'o3-pro', name: 'o3-pro', developer: 'OpenAI', aliases: ['o3-pro'] },
];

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

function resolveAgent(firstAuthor) {
  if (!firstAuthor) return null;
  const k = norm(firstAuthor);
  return AGENT_REGISTRY.find((a) => a.aliases.includes(k)) ?? null;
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

function parseFirstAuthor(authorsJson) {
  try {
    const arr = JSON.parse(authorsJson);
    if (!Array.isArray(arr) || arr.length === 0) return '';
    const first = arr[0];
    if (typeof first === 'string') return first.trim();
    if (first && typeof first === 'object' && typeof first.name === 'string') return first.name.trim();
  } catch {
    // ignore
  }
  return '';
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
const agents = new Map();
const sources = new Map();
const unmatchedAuthors = new Map();
const unmatchedJournalRefs = new Map();
let unregistered = 0;
let lastAccession = null;
let scanned = 0;
let lastId = '';

while (true) {
  const sql = `SELECT id, authors_json, journal_ref, comments, announced_date, submitted_at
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

    const firstAuthor = parseFirstAuthor(row.authors_json);
    const agent = resolveAgent(firstAuthor);
    if (agent) {
      const cur = agents.get(agent.slug) ?? { n: 0, first: d, last: d };
      cur.n += 1;
      if (d && (!cur.first || d < cur.first)) cur.first = d;
      if (d && (!cur.last || d > cur.last)) cur.last = d;
      agents.set(agent.slug, cur);
    } else {
      unregistered++;
      if (firstAuthor) {
        unmatchedAuthors.set(firstAuthor, (unmatchedAuthors.get(firstAuthor) ?? 0) + 1);
      }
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
for (const [slug, info] of agents.entries()) {
  statements.push(
    `INSERT INTO home_rollup (kind,key,n,first_date,last_date) VALUES ('agent',${sqlEscape(slug)},${info.n},${sqlEscape(info.first)},${sqlEscape(info.last)});`
  );
}
for (const [slug, info] of sources.entries()) {
  statements.push(
    `INSERT INTO home_rollup (kind,key,n,first_date,last_date) VALUES ('source',${sqlEscape(slug)},${info.n},${sqlEscape(info.first)},${sqlEscape(info.last)});`
  );
}
if (unregistered > 0) {
  statements.push(
    `INSERT INTO home_rollup (kind,key,n) VALUES ('meta','unregistered',${unregistered});`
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
console.log(`  days: ${days.size}, registered agents: ${agents.size}, sources: ${sources.size}, unregistered: ${unregistered}, lastAccession: ${lastAccession}`);

const topAuthors = Array.from(unmatchedAuthors.entries()).sort((a, b) => b[1] - a[1]).slice(0, 50);
if (topAuthors.length) {
  console.log('\nTop 50 unmatched first authors:');
  for (const [k, v] of topAuthors) console.log(`  ${String(v).padStart(6)}  ${k}`);
}

const topJrefs = Array.from(unmatchedJournalRefs.entries()).sort((a, b) => b[1] - a[1]).slice(0, 50);
if (topJrefs.length) {
  console.log('\nTop 50 unmatched journal_ref values:');
  for (const [k, v] of topJrefs) console.log(`  ${String(v).padStart(6)}  ${k}`);
}
