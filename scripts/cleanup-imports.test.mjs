import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName } from 'pdf-lib';
import { candidate, correctionSql, scanQuery } from './cleanup-imports.mjs';
import { repairArchivalPdf } from './repair-archival-pdf.mjs';

const paper = '2612.79125';
const comments = 'SciScape (sciscape.io) | https://sciscape.io/p/b88809b53cc79ede44fa42731e56958efbf43811a430422e4754de9f639e2aa2';
const author = { name: "J. O'Neil", affiliation: 'A; B' };

function fixture(authors = [{ name: 'Grok 4' }, author]) {
  const db = new DatabaseSync(':memory:');
  const migrate = (file) => db.exec(readFileSync('migrations/' + file, 'utf8'));
  const files = readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort();
  files.filter((f) => f < '0015').forEach(migrate);
  db.prepare(`INSERT INTO papers
    (id,yymm,title,abstract,authors_json,authors_text,primary_category,categories_json,categories_text,
     comments,submitter_name,submitted_at,updated_at,announced_date,has_pdf)
    VALUES (?, '2612','Example','Text',?,?,'cs.AI','["cs.AI"]','cs.AI',?,'Test','2026-12-01','2026-12-01','2026-12-01',0)`
  ).run(paper, JSON.stringify(authors), authors.map((a) => a.name).join(', '), comments);
  db.exec(`INSERT INTO paper_versions(paper_id,version,submitted_at,authors_json,validation_status)
    SELECT id,1,submitted_at,authors_json,'valid' FROM papers;
    INSERT INTO home_rollup(kind,key,n) VALUES ('agent','grok-4',1);`);
  files.filter((f) => f >= '0015').forEach(migrate);
  return db;
}

test('upgrade retains FTS and resets counts without promoting old author names', async () => {
  const db = fixture();
  const search = (term) => db.prepare('SELECT count(*) AS n FROM papers_fts WHERE papers_fts MATCH ?').get(term).n;
  assert.equal(search('authors_text:grok'), 1);
  assert.equal(search('ai_models_json:grok'), 0);
  assert.equal(db.prepare("SELECT * FROM home_rollup WHERE kind='agent'").get(), undefined);
  const row = db.prepare(scanQuery('')).get();
  assert.ok(await candidate(row));
  assert.ok(!await candidate({ ...row, comments: 'unknown origin' }));
  assert.ok(!await candidate({ ...row, authors_json: '[{"name":"Grok 4","affiliation":"Lab"}]' }));
  assert.ok(!await candidate({ ...row, authors_json: '[{"name":"GPT-5.2"}]' }));
  const sql = correctionSql(row);
  db.exec(sql);
  db.exec(sql);
  for (const table of ['papers', 'paper_versions']) {
    const current = db.prepare('SELECT * FROM ' + table).get();
    assert.deepEqual(JSON.parse(current.authors_json), [author]);
    assert.equal(current.ai_models_json, '[]');
  }
  assert.equal(search('authors_text:grok'), 0);
  assert.equal(search('authors_text:neil'), 1);
  assert.equal(db.prepare('SELECT authors_text FROM papers').get().authors_text, author.name);
});

test('stale plans, claimed papers and separate version changes are protected', () => {
  for (const change of ["UPDATE papers SET updated_at='changed'", "UPDATE papers SET submitter_user_id='user'",
    "UPDATE paper_versions SET authors_json='[]'", "UPDATE papers SET ai_models_json='[\"Explicit\"]'"]) {
    const db = fixture();
    const row = db.prepare(scanQuery('')).get();
    db.exec(change);
    db.exec(correctionSql(row));
    assert.equal(db.prepare('SELECT authors_json FROM papers').get().authors_json, row.authors_json);
    if (!change.includes('UPDATE paper_versions')) {
      assert.equal(db.prepare('SELECT authors_json FROM paper_versions').get().authors_json, row.authors_json);
    }
  }
});

test('a reviewed model-only import can have an empty byline', () => {
  const db = fixture([{ name: 'Grok 4' }]);
  const row = db.prepare(scanQuery('')).get();
  db.exec(correctionSql(row));
  assert.equal(db.prepare('SELECT authors_json FROM papers').get().authors_json, '[]');
});

test('staged copies change both pointers and the version pin together', () => {
  const db = fixture();
  db.exec("UPDATE papers SET has_pdf=1, pdf_r2_key='original'; UPDATE paper_versions SET pdf_r2_key='original', pdf_etag='old'");
  const row = db.prepare(scanQuery('')).get();
  assert.throws(() => correctionSql(row), /PDF review/);
  db.exec(correctionSql(row, { key: 'copy', digest: 'digest', etag: 'new', size: 42 }));
  for (const table of ['papers', 'paper_versions']) {
    const r = db.prepare('SELECT * FROM ' + table).get();
    assert.equal(r.pdf_r2_key, 'copy');
    assert.equal(r.pdf_sha256, 'digest');
    assert.equal(r.pdf_size_bytes ?? r.size_bytes, 42);
  }
  assert.equal(db.prepare('SELECT pdf_etag FROM paper_versions').get().pdf_etag, 'new');
});

test('corrects only archival bylines and PDF author metadata, leaving body mentions intact', async () => {
  const pdf = await PDFDocument.create();
  pdf.setAuthor('Grok 4, A. Smith');
  const page = pdf.addPage();
  const text = `(AI-RXIV ARCHIVAL PREPRINT  |  arXiv:${paper}v1 [cs.AI]) Tj
BT /F3 10.5 Tf 56.0 651.0 Td (Grok 4, A. Smith) Tj ET
(Grok 4 is a research subject) Tj`;
  page.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.flateStream(text)));
  await assert.rejects(repairArchivalPdf(await pdf.save(), paper, 'Grok 4'));
  pdf.setProducer('AI-RXIV Archival PDF Engine');
  const original = await pdf.save();
  await assert.rejects(repairArchivalPdf(original, '2612.00001', 'Grok 4'));
  const result = await PDFDocument.load(await repairArchivalPdf(original, paper, 'Grok 4'));
  assert.equal(result.getAuthor(), 'A. Smith');
  assert.equal(inflateSync(result.getPage(0).node.Contents().contents).toString(), text.replace('Grok 4, ', ''));
});
