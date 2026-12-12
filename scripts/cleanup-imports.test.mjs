import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName } from 'pdf-lib';
import { candidate, correctionSql, scanQuery } from './cleanup-imports.mjs';
import { batchSql, classify, loadEvidence } from './backfill-models.mjs';
import { dispatchBylinePdfs, consumeBylinePdfs } from '../src/db/byline-pdfs.ts';
import { repairArchivalPdf } from '../src/lib/archival-pdf.ts';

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
  migrate('0015_ai_models.sql'); // Exercise the manual path before the automatic cleanup.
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

const automatic = readFileSync('migrations/0016_remove_synthetic_bylines.sql', 'utf8');

test('generated migration uses the reviewed SQL and unique bounded snapshot', () => {
  assert.ok(automatic.endsWith(readFileSync('scripts/apply-byline-cleanup.sql', 'utf8')));
  const ids = [...automatic.matchAll(/^\('(\d{4}\.\d{5})',/gm)].map(m => m[1]);
  assert.equal(ids.length, 42595);
  assert.equal(new Set(ids).size, ids.length);
});

test('migration removes only the first credit from both records and author search', () => {
  const rest = [author, { name: 'Grok 4', affiliation: 'Explicit coauthor' }];
  for (const remaining of [[], [author], rest]) {
    const db = fixture([{ name: 'Grok 4' }, ...remaining]);
    db.exec('UPDATE paper_versions SET authors_json=NULL');
    db.exec(automatic);
    const updated = db.prepare('SELECT * FROM papers').get();
    const version = db.prepare('SELECT * FROM paper_versions').get();
    const log = db.prepare('SELECT * FROM byline_corrections').get();
    assert.deepEqual(JSON.parse(log.old_authors), [{ name: 'Grok 4' }, ...remaining]);
    assert.equal(log.pdf_state, 'none');
    assert.deepEqual(JSON.parse(updated.authors_json), remaining);
    assert.equal(updated.authors_json, version.authors_json);
    assert.equal(updated.authors_text, remaining.map(a => a.name).join(', '));
    assert.equal(updated.ai_models_json, '[]');
    assert.equal(version.ai_models_json, '[]');
    assert.equal(db.prepare("SELECT count(*) n FROM papers_fts WHERE papers_fts MATCH 'authors_text:grok'").get().n,
      Number(remaining.length === 2));
    assert.equal(db.prepare("SELECT count(*) n FROM papers_fts WHERE papers_fts MATCH 'authors_text:neil'").get().n,
      Number(remaining.length > 0));
    db.close();
  }
});

test('migration skips changed, claimed, disclosed and ambiguous records', () => {
  for (const change of [
    "UPDATE papers SET submitter_user_id='user'",
    "UPDATE papers SET is_seed=1",
    "UPDATE papers SET status='withdrawn'",
    "UPDATE papers SET comments=comments||'changed'",
    "UPDATE papers SET ai_models_json='[\"Explicit\"]'",
    "UPDATE paper_versions SET ai_models_json='[\"Explicit\"]'",
    "UPDATE paper_versions SET authors_json='[]'",
    "UPDATE paper_versions SET comments='other'",
    "UPDATE paper_versions SET validation_status='pending'",
    "INSERT INTO paper_versions(paper_id, version, submitted_at) SELECT id,2,submitted_at FROM papers",
    "UPDATE papers SET authors_json=json_set(authors_json,'$[0].affiliation','Lab'); UPDATE paper_versions SET authors_json=NULL",
    "UPDATE papers SET authors_json=json_set(authors_json,'$[0].name','GPT-5.2'); UPDATE paper_versions SET authors_json=NULL",
  ]) {
    const db = fixture();
    db.exec(change);
    const before = db.prepare('SELECT authors_json FROM papers').get();
    db.exec(automatic);
    assert.equal(db.prepare('SELECT * FROM byline_corrections').get(), undefined, change);
    assert.deepEqual(db.prepare('SELECT authors_json FROM papers').get(), before, change);
    db.close();
  }
});

test('the original source credits Gemini 3 Pro on 2512.41577 despite a matching hash', async () => {
  assert.ok(!automatic.includes("'2512.41577'"));
  assert.equal(await candidate({
    id: '2512.41577', authors_json: '[{"name":"Gemini 3 Pro"}]',
    comments: 'aiXiv (aixiv.science) | aixiv.251217.000003 | https://aixiv.science/abs/aixiv.251217.000003',
  }), false);
});

test('scheduled repair switches both pins once and protects original, changed and unrecognized PDFs', async () => {
  const pdf = await PDFDocument.create();
  pdf.setAuthor('Grok 4, A. Smith');
  const page = pdf.addPage();
  page.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.flateStream(
    `(AI-RXIV ARCHIVAL PREPRINT  |  arXiv:${paper}v1 [cs.AI]) Tj
BT /F3 10.5 Tf 56.0 651.0 Td (Grok 4, A. Smith) Tj ET`)));
  const manuscript = await pdf.save();
  pdf.setProducer('AI-RXIV Archival PDF Engine');
  const generated = await pdf.save();
  for (const mode of ['corrected', 'backfilled', 'source', 'stale', 'claimed']) {
    const db = fixture([{ name: 'Grok 4' }, { name: 'A. Smith' }]);
    db.exec("UPDATE papers SET has_pdf=1,pdf_r2_key='original'; UPDATE paper_versions SET pdf_r2_key='original',pdf_etag='old'");
    db.exec(automatic);
    if (mode === 'backfilled') {
      const evidence = loadEvidence();
      const cleaned = db.prepare(scanQuery('')).get();
      assert.equal(await classify(cleaned, evidence), 'ready');
      db.exec(batchSql([cleaned], evidence));
      assert.equal(db.prepare('SELECT pdf_state FROM byline_corrections').get().pdf_state, 'pending');
    }
    db.exec(readFileSync('migrations/0017_sciscape_pdfs.sql', 'utf8'));
    if (mode === 'claimed') db.exec("UPDATE papers SET submitter_user_id='new-owner'");
    const DB = {
      prepare: (query) => ({
        all: () => ({ results: db.prepare(query).all() }),
        bind: (...args) => ({
          all: () => ({ results: db.prepare(query).all(...args) }),
          run: () => db.prepare(query).run(...args),
        }),
      }),
      batch: cmds => cmds.forEach(cmd => cmd.run()),
    };
    const original = mode === 'source' ? manuscript : generated;
    const objects = new Map([['original', original]]);
    const PDF_BUCKET = {
      get: key => ({
        size: objects.get(key).length,
        httpEtag: key === 'original' && mode !== 'stale' ? 'old' : 'new',
        arrayBuffer: () => objects.get(key),
        body: { cancel() {} },
      }),
      put: (key, bytes) => {
        assert.ok(!objects.has(key));
        objects.set(key, bytes);
      },
    };
    const messages = [];
    const env = { DB, PDF_BUCKET, BYLINE_PDFS_PER_MINUTE: '1000',
      INGEST_QUEUE: { sendBatch: batch => messages.push(...batch) } };
    await dispatchBylinePdfs(env);
    const { paperIds, jobId } = messages[0].body;
    await consumeBylinePdfs(env, paperIds, jobId);
    await consumeBylinePdfs(env, paperIds, jobId);
    await dispatchBylinePdfs(env);
    assert.equal(messages.length, 1);
    const row = db.prepare('SELECT * FROM papers').get();
    const v = db.prepare('SELECT * FROM paper_versions').get();
    assert.equal(objects.get('original'), original);
    assert.equal(row.pdf_r2_key, v.pdf_r2_key);
    assert.equal(row.pdf_sha256, v.pdf_sha256);
    const repaired = mode === 'corrected' || mode === 'backfilled';
    assert.equal(db.prepare('SELECT pdf_state FROM byline_corrections').get().pdf_state,
      repaired ? 'corrected' : 'review');
    if (mode === 'backfilled') {
      assert.equal(row.ai_models_json, '["gpt-6.2-sol"]');
      assert.equal(v.ai_models_json, row.ai_models_json);
      assert.equal(row.authors_json, '[{"name":"A. Smith"}]');
      assert.equal(v.authors_json, row.authors_json);
    }
    if (repaired) {
      assert.equal(row.pdf_r2_key, `corrections/${paper}/${row.pdf_sha256}.pdf`);
      assert.equal(v.pdf_etag, 'new');
      assert.equal((await PDFDocument.load(objects.get(row.pdf_r2_key))).getAuthor(), 'A. Smith');
    } else {
      assert.equal(row.pdf_r2_key, 'original');
      assert.equal(v.pdf_etag, 'old');
    }
    db.close();
  }
});
