import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { batchSql, classify, loadEvidence, verifySci } from './backfill-models.mjs';
import { scanQuery } from './cleanup-imports.mjs';

const evidence = loadEvidence();
const id = '2612.79125';
const entry = evidence.get(id);
const row = {
  id, latest_version: 1, updated_at: '2026-12-10', title: "Test; O'Brien", journal_ref: null,
  comments: 'SciScape (sciscape.io) | ' + entry.url, authors_json: '[{"name":"Andrii Zahorodnii"}]',
};

test('source evidence is independent of the imported first author', async () => {
  assert.deepEqual(entry.models, ['gpt-6.2-sol']);
  assert.equal(await classify(row, evidence), 'ready');
  assert.equal(await classify({ ...row, authors_json: '[{"name":"Grok 4"}]' }, evidence), 'needsCleanup');
  assert.equal(await classify({ ...row, comments: row.comments + '0' }, evidence), 'sourceChanged');
  assert.equal(await classify({ ...row, latest_version: 2 }, evidence), 'versioned');
  assert.equal(await classify({ ...row, id: '0000.00000' }, evidence), 'noEvidence');
  assert.ok([...evidence.values()].some((e) => e.models.length > 1));
  const duplicate = evidence.get('2408.07524');
  assert.equal(await classify({
    ...row, id: duplicate.id, comments: 'The AI Scientist (SakanaAI/AI-Scientist) | ' + duplicate.url,
    authors_json: '[{"name":"The AI Scientist (Claude 3.5 Sonnet)"}]',
  }, evidence), 'needsCleanup');
});

test('0016 preserves a verified aiXiv credit that remains eligible for disclosure', async () => {
  const verified = evidence.get('2512.41577');
  assert.deepEqual(verified.models, ['Gemini 3 Pro', 'ChatGPT 5.2']);
  assert.equal(await classify({
    ...row, id: verified.id, comments: 'aiXiv (aixiv.science) | aixiv.251217.000003 | ' + verified.url,
    authors_json: JSON.stringify([...verified.models, 'Sylvain Gagné'].map(name => ({ name }))),
  }, evidence), 'ready');
});

test('a paper must bind the exact file and every proposed label must appear in its model fields', () => {
  const hash = (v) => createHash('sha256').update(v).digest('hex');
  const bytes = Buffer.from('{"agents":[{"tool":"Codex","model":"gpt-6.2-sol"},{"tool":"Other"}]}');
  const manifest = JSON.stringify({ files: { 'files/sciscape/agents.json': { bytes: bytes.length, sha256: hash(bytes) } } });
  const record = { ...entry, hash: hash(bytes), publication: hash(manifest) };
  verifySci(record, manifest, bytes);
  assert.throws(() => verifySci(record, manifest + ' ', bytes));
  assert.throws(() => verifySci(record, manifest, bytes.toString().toUpperCase()));
  assert.throws(() => verifySci({ ...record, models: ['Codex'] }, manifest, bytes));
  assert.throws(() => verifySci({ ...record, models: ['Grok 4'] }, manifest, bytes));
});

function database() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').filter((s) => s.endsWith('.sql')).sort()) {
    db.exec(readFileSync('migrations/' + f, 'utf8'));
  }
  db.prepare(`INSERT INTO papers
    (id,yymm,title,abstract,authors_json,authors_text,primary_category,categories_json,categories_text,
     comments,submitter_name,submitted_at,updated_at,announced_date,pdf_r2_key)
    VALUES (?, '2612',?,'Text',?,'Andrii Zahorodnii','cs.AI','["cs.AI"]','cs.AI',?,'Import',?,?,?,'original')`
  ).run(id, row.title, row.authors_json, row.comments, row.updated_at, row.updated_at, row.updated_at);
  db.exec(`INSERT INTO paper_versions(paper_id,version,submitted_at,authors_json,comments,pdf_r2_key)
    SELECT id,1,submitted_at,authors_json,comments,pdf_r2_key FROM papers`);
  return db;
}

test('batch updates both records, refreshes FTS and skips repeats', () => {
  const db = database();
  const text = batchSql([db.prepare(scanQuery('')).get()], evidence);
  db.exec(text);
  const count = db.prepare('SELECT total_changes() AS n').get().n;
  db.exec(text);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, count);
  for (const table of ['papers', 'paper_versions']) {
    const item = db.prepare('SELECT * FROM ' + table).get();
    assert.deepEqual(JSON.parse(item.ai_models_json), entry.models);
    assert.equal(item.authors_json, row.authors_json);
    assert.equal(item.pdf_r2_key, 'original');
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM papers_fts WHERE papers_fts MATCH 'ai_models_json:sol'").get().n, 1);
  assert.equal(db.prepare(scanQuery('')).get(), undefined);
  db.close();
});

test('skip both records on stale state, existing disclosures, ownership or version conflicts', () => {
  for (const change of [
    "UPDATE papers SET title='Changed'", "UPDATE papers SET updated_at='later'",
    "UPDATE papers SET comments='elsewhere'", "UPDATE papers SET submitter_user_id='user'",
    "UPDATE papers SET status='withdrawn'", 'UPDATE papers SET is_seed=1',
    'UPDATE papers SET latest_version=2', "UPDATE papers SET authors_json='[]'",
    "UPDATE papers SET ai_models_json='[\"Existing\"]'", "UPDATE paper_versions SET ai_models_json='[\"Existing\"]'",
    "UPDATE paper_versions SET authors_json='[]'", "UPDATE paper_versions SET comments='old'",
    "UPDATE paper_versions SET source_type='withdrawn'", "UPDATE paper_versions SET journal_ref='different'",
    "UPDATE paper_versions SET validation_status='pending'",
  ]) {
    const db = database();
    db.exec(change);
    const count = () => db.prepare('SELECT total_changes() AS n').get().n;
    const before = count();
    db.exec(batchSql([row], evidence));
    assert.equal(count(), before, change);
    db.close();
  }
});
