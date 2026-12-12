#!/usr/bin/env node
// Offline planning only. Source evidence is pinned in model-data, never fetched by the Worker.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { matchesLegacyByline } from '../src/lib/legacy-byline.ts';
import { validateModels } from '../src/lib/model-values.ts';
import { scan, sql } from './cleanup-imports.mjs';

const data = (file) => new URL('./model-data/' + file, import.meta.url);
const lines = (file) => readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).filter(Boolean);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha = /^[a-f0-9]{64}$/;

export function loadEvidence() {
  const evidence = new Map();
  function add(row) {
    const { id, models, url } = row;
    assert.match(id, /^\d{4}\.\d{5}$/);
    assert.ok(!evidence.has(id), 'Duplicate evidence for ' + id);
    assert.equal(new URL(url).protocol, 'https:');
    assert.ok(models.length);
    assert.deepEqual(validateModels(models), { ok: true, models });
    evidence.set(id, row);
  }

  const files = new Map();
  for (const { hash, models } of lines(data('disclosures.jsonl')).map(JSON.parse)) {
    assert.match(hash, sha);
    assert.ok(!files.has(hash));
    files.set(hash, models);
  }
  for (const line of lines(data('sciscape.tsv'))) {
    const [id, publication, hash] = line.split('\t');
    assert.match(publication, sha);
    assert.ok(files.has(hash), 'Missing disclosure for ' + id);
    add({ id, source: 'SciScape', url: 'https://sciscape.io/p/' + publication,
      publication, hash, models: files.get(hash) });
  }
  for (const row of lines(data('other.jsonl')).map(JSON.parse)) add(row);
  return evidence;
}

// Recheck both content addresses. Different papers may publish identical disclosure bytes.
export function verifySci(row, manifestBytes, agentBytes) {
  assert.equal(digest(manifestBytes), row.publication);
  const entry = JSON.parse(manifestBytes).files['files/sciscape/agents.json'];
  assert.equal(entry.sha256, row.hash);
  assert.equal(entry.bytes, agentBytes.length);
  assert.equal(digest(agentBytes), row.hash);
  const file = JSON.parse(agentBytes);
  // A few early publishers used a bare list or a single agent object.
  const agents = Array.isArray(file) ? file : file.agents ?? [file];
  const labels = new Set(agents.map((a) => a.model?.trim().toLowerCase()));
  for (const name of row.models) assert.ok(labels.has(name.toLowerCase()), row.id + ' ' + name);
}

export async function classify(row, evidence) {
  const entry = evidence.get(row.id);
  if (!entry) return 'noEvidence';
  const parts = row.comments?.split(' | ');
  if (parts?.at(-1)?.trim() !== entry.url || parts[0].split(' (')[0] !== entry.source) return 'sourceChanged';
  if (row.latest_version !== 1) return 'versioned';
  const authors = JSON.parse(row.authors_json);
  // Some duplicate Sakana imports have generic generator/reviewer credits
  // that conflict with per-paper evidence and fall outside the legacy hash pool.
  if (['The AI Scientist', 'Sakana AI Scientist'].includes(entry.source) &&
      authors.some((a) => /Claude|GPT-4o/i.test(a.name))) return 'needsCleanup';
  const [first] = authors;
  if (await matchesLegacyByline(row.id, first?.name, row.comments, row.journal_ref)) return 'needsCleanup';
  return 'ready';
}

// Freeze eligible IDs once per file. Apply a whole file in one D1 import so both
// tables change together. Never copy a model into authors or alter the PDF.
export function batchSql(rows, evidence) {
  const inserts = rows.map((r) => {
    const models = sql(JSON.stringify(evidence.get(r.id).models));
    return `INSERT INTO model_backfill_batch (id, models)
SELECT p.id, ${models} FROM papers p JOIN paper_versions v ON v.paper_id=p.id AND v.version=1
WHERE p.id=${sql(r.id)} AND p.latest_version=1 AND p.status='published'
  AND p.is_seed=0 AND p.submitter_user_id IS NULL AND p.updated_at=${sql(r.updated_at)}
  AND p.title=${sql(r.title)} AND p.comments=${sql(r.comments)} AND p.journal_ref IS ${sql(r.journal_ref)}
  AND p.authors_json=${sql(r.authors_json)} AND p.ai_models_json='[]'
  AND v.validation_status='valid' AND v.source_type<>'withdrawn' AND v.ai_models_json='[]'
  AND (v.journal_ref IS NULL OR v.journal_ref=p.journal_ref)
  AND (v.title IS NULL OR v.title=p.title) AND (v.comments IS NULL OR v.comments=p.comments)
  AND (v.authors_json IS NULL OR v.authors_json=p.authors_json)
  AND NOT EXISTS (SELECT 1 FROM paper_versions WHERE paper_id=p.id AND version<>1);`;
  });
  return `CREATE TABLE model_backfill_batch (id TEXT PRIMARY KEY, models TEXT NOT NULL);
${inserts.join('\n')}
UPDATE paper_versions SET ai_models_json=(SELECT models FROM model_backfill_batch WHERE id=paper_id)
  WHERE version=1 AND paper_id IN (SELECT id FROM model_backfill_batch);
UPDATE papers SET ai_models_json=(SELECT models FROM model_backfill_batch WHERE id=papers.id),
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), oai_datestamp=date('now')
  WHERE id IN (SELECT id FROM model_backfill_batch);
DROP TABLE model_backfill_batch;
`;
}

export async function plan(rows, evidence, out) {
  const seen = new Set();
  const ready = [];
  const counts = {};
  const report = [];
  for (const row of rows) {
    assert.ok(!seen.has(row.id), 'Repeated scan ID ' + row.id);
    seen.add(row.id);
    const status = await classify(row, evidence);
    counts[status] = (counts[status] ?? 0) + 1;
    if (status === 'ready') ready.push(row);
    if (evidence.has(row.id)) report.push(JSON.stringify({ ...evidence.get(row.id), status }));
  }
  mkdirSync(out); // Refuse to mix a new plan with old SQL files.
  writeFileSync(join(out, 'review.jsonl'), report.join('\n') + '\n');
  for (let i = 0; i < ready.length; i += 100) {
    const file = String(1 + i / 100).padStart(4, '0') + '.sql';
    writeFileSync(join(out, file), batchSql(ready.slice(i, i + 100), evidence));
  }
  return { scanned: seen.size, ...counts, absentFromScan: evidence.size - report.length };
}

async function main([mode, input, out]) {
  if (mode === '--scan' && ['--local', '--remote'].includes(input)) return scan(input, true);
  const evidence = loadEvidence();
  if (mode === '--verify-sci' && input) {
    let verified = 0;
    for (const row of evidence.values()) {
      if (row.source !== 'SciScape') continue;
      verifySci(row, readFileSync(join(input, 'manifests', row.publication)),
        readFileSync(join(input, 'agents', row.hash)));
      verified++;
    }
    return console.log({ verified });
  }
  if (mode === '--plan' && input && out) return console.log(await plan(lines(input).map(JSON.parse), evidence, out));
  throw new Error('Use --scan --local|--remote, --plan SCAN.jsonl NEW_DIR or --verify-sci DIR');
}

if (import.meta.main) await main(process.argv.slice(2));
