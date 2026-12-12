import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { processBylinePdfs } from '../src/db/byline-pdfs.ts';
import { consumeSciScapePdf, dispatchSciScapePdfs, checkSciScapePdf } from '../src/db/sciscape-pdfs.ts';

const id = '2611.70775';
const digest = 'a5131355b9615ad61701e5d9153c945a9c7131afa9f7fc74727e0c5924dba0c6';
const comment = 'SciScape (sciscape.io) | TESS | https://sciscape.io/p/' + digest;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function archival(generated, pages = 1, source = digest) {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= pages; i++) {
    const page = doc.addPage();
    const body = i === 1 ? `(AI-RXIV ARCHIVAL PREPRINT  |  arXiv:${id}v1 [astro-ph.EP]) Tj
BT /F3 10.5 Tf 56.0 651.0 Td (GPT-5.2, A. Scientist) Tj ET` : `(AI-RXIV:${id}v1  --  TESS) Tj ET`;
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(`${body}
BT /F1 8 Tf 56 34 Td (https://sciscape.io/p/${source}) Tj ET
BT /F1 8 Tf 501 34 Td (Page ${i} of ${pages}) Tj ET`)));
  }
  doc.setAuthor('GPT-5.2, A. Scientist');
  if (generated) doc.setProducer('AI-RXIV Archival PDF Engine');
  return doc.save();
}

async function rendered() {
  const doc = await PDFDocument.create();
  doc.addPage();
  doc.addPage();
  const metadata = doc.context.stream(`<dc:identifier>sci:sha256:${digest}</dc:identifier>
    <dc:source>https://sciscape.io/p/${digest}</dc:source>
    <xmp:CreatorTool>SciScape paper renderer</xmp:CreatorTool>`, { Type: 'Metadata', Subtype: 'XML' });
  doc.catalog.set(PDFName.of('Metadata'), doc.context.register(metadata));
  return doc.save();
}

function setup({ file, future = false, comments = comment, before = '' } = {}) {
  const db = new DatabaseSync(':memory:');
  const migrate = file => db.exec(readFileSync('migrations/' + file, 'utf8'));
  const files = readdirSync('migrations').filter(f => f.endsWith('.sql')).sort();
  files.filter(f => f < '0016').forEach(migrate);
  const upgrade = () => files.filter(f => f >= '0016').forEach(migrate);
  if (future) upgrade();
  db.prepare(`INSERT INTO papers
    (id,yymm,title,abstract,authors_json,authors_text,primary_category,categories_json,categories_text,
     comments,journal_ref,submitter_name,submitted_at,updated_at,announced_date,has_pdf,pdf_r2_key)
    VALUES (?, '2611','TESS','Text',?,?,'astro-ph.EP','["astro-ph.EP"]','astro-ph.EP',?,?,
      'Catalog','2026-11-09','2026-11-09','2026-11-09',?,?)`).run(
    id, '[{"name":"GPT-5.2"},{"name":"A. Scientist"}]', 'GPT-5.2, A. Scientist', comments,
    'SciScape Research Catalog (a5131355b961)', Number(!!file), file ? 'original' : null);
  db.exec(`INSERT INTO paper_versions(paper_id,version,submitted_at,authors_json,comments,journal_ref,pdf_r2_key,pdf_etag)
    SELECT id,1,submitted_at,authors_json,comments,journal_ref,pdf_r2_key,
      CASE WHEN has_pdf THEN 'pin' END FROM papers`);
  if (before) db.exec(before);
  if (!future) upgrade();

  const objects = new Map(file ? [['original', file]] : []);
  const messages = [];
  const env = {
    DB: {
      prepare(sql) {
        const s = db.prepare(sql);
        return { all: () => ({ results: s.all() }), bind: (...args) => ({
          first: () => s.get(...args), all: () => ({ results: s.all(...args) }), run: () => s.run(...args),
        }) };
      },
      batch(statements) {
        db.exec('BEGIN');
        try {
          statements.forEach(s => s.run());
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
    },
    PDF_BUCKET: {
      put(key, bytes, options) {
        assert.equal(options.onlyIf.etagDoesNotMatch, '*');
        if (!objects.has(key)) objects.set(key, bytes);
      },
      head(key) {
        const bytes = objects.get(key);
        return bytes && { size: bytes.byteLength, httpEtag: key === 'original' ? 'pin' : sha(bytes) };
      },
      get(key) {
        const bytes = objects.get(key);
        return bytes && { ...this.head(key), body: { cancel() {} }, arrayBuffer: () => bytes.slice().buffer };
      },
    },
    INGEST_QUEUE: { sendBatch: batch => messages.push(...batch.map(m => m.body)) },
    SCISCAPE_BROWSER: {}, SCISCAPE_PDFS_PER_MINUTE: '5',
  };
  const row = table => db.prepare('SELECT * FROM ' + table).get();
  const job = () => row('sciscape_pdf_jobs');
  const dispatch = async () => {
    await dispatchSciScapePdfs(env);
    return messages.at(-1)?.jobId;
  };
  return { db, env, objects, messages, dispatch, row, job };
}

test('0016 finishes first, then both pointers switch once and the fallback remains intact', async () => {
  const original = await archival(true);
  const { db, env, objects, messages, dispatch, row, job } = setup({ file: original });
  assert.equal(job().state, 'waiting');
  assert.equal(await dispatch(), undefined);
  await processBylinePdfs(env);
  const fallback = row('papers').pdf_r2_key;
  assert.match(fallback, /^corrections\//);
  assert.equal(job().state, 'queued');
  db.exec(`UPDATE papers SET ai_models_json='["Disclosed"]'; UPDATE paper_versions SET ai_models_json='["Disclosed"]'`);
  const token = await dispatch();
  await dispatch();
  assert.equal(messages.length, 1);
  const bytes = await rendered();
  await consumeSciScapePdf(env, id, token, async (_, sci) => {
    assert.equal(sci, digest);
    assert.equal(row('papers').pdf_r2_key, fallback);
    return bytes;
  });
  await consumeSciScapePdf(env, id, token, assert.fail);
  assert.equal(job().state, 'done');
  assert.equal(job().attempts, 1);
  assert.equal(job().old_key, fallback);
  assert.ok(objects.has(fallback));
  assert.deepEqual(objects.get('original'), original);
  for (const table of ['papers', 'paper_versions']) {
    const r = row(table);
    assert.equal(r.pdf_r2_key, `sciscape/${digest}/${sha(bytes)}.pdf`);
    assert.equal(r.pdf_sha256, sha(bytes));
    assert.equal(r.pdf_pages, 2);
    assert.equal(r.pdf_size_bytes ?? r.size_bytes, bytes.length);
    assert.equal(r.authors_json, '[{"name":"A. Scientist"}]');
    assert.equal(r.ai_models_json, '["Disclosed"]');
  }
  assert.equal(row('paper_versions').pdf_etag, sha(bytes));
});

test('metadata-only imports self-enqueue and expired deliveries lose ownership', async () => {
  const { db, env, dispatch, row, job } = setup({ future: true });
  await dispatchSciScapePdfs({ ...env, SCISCAPE_PDFS_PER_MINUTE: '0' });
  assert.equal(job().state, 'queued');
  const stale = await dispatch();
  db.exec('UPDATE sciscape_pdf_jobs SET due=0');
  const fresh = await dispatch();
  assert.notEqual(stale, fresh);
  await consumeSciScapePdf(env, id, stale, assert.fail);
  assert.equal(job().attempts, 0);
  await consumeSciScapePdf(env, id, fresh, rendered);
  assert.equal(job().state, 'done');
  assert.equal(row('papers').has_pdf, 1);
});

test('a real one-page paper stays untouched even with matching text', async () => {
  const { env, dispatch, row, job, objects } = setup({ future: true, file: await archival(false) });
  await consumeSciScapePdf(env, id, await dispatch(), assert.fail);
  assert.equal(job().state, 'review');
  assert.match(job().reason, /placeholder/);
  assert.equal(row('papers').pdf_r2_key, 'original');
  assert.equal(objects.size, 1);
});

test('reject ambiguous catalog records and recheck ownership at publication', async () => {
  for (const comments of [comment + ' trailing', comment.replace('sciscape.io/p', 'example.org/p'),
    comment.slice(0, -1) + 'x', comment.replace(digest, '1'.repeat(64))]) {
    assert.equal(setup({ future: true, comments }).job(), undefined);
  }
  const { env, db, dispatch, row, job } = setup();
  await consumeSciScapePdf(env, id, await dispatch(), async () => {
    db.exec("UPDATE papers SET submitter_user_id='claimed'");
    return rendered();
  });
  assert.equal(job().state, 'review');
  assert.equal(row('papers').has_pdf, 0);
  assert.equal(row('paper_versions').pdf_r2_key, null);
});

test('wrong SCI identity and malformed downloads never reach storage', async () => {
  assert.equal(await checkSciScapePdf(await rendered(), '0'.repeat(64)), 0);
  const { env, dispatch, job, objects } = setup({ future: true });
  await consumeSciScapePdf(env, id, await dispatch(), async () => Buffer.from('<html>Opening paper</html>'));
  assert.equal(job().state, 'review');
  assert.equal(objects.size, 0);
});

test('renderer failures back off and stop after five attempts', async t => {
  t.mock.method(console, 'error', () => {});
  const { db, env, dispatch, job, row } = setup({ future: true });
  for (let i = 1; i <= 5; i++) {
    db.exec('UPDATE sciscape_pdf_jobs SET due=0');
    await consumeSciScapePdf(env, id, await dispatch(), async () => { throw new Error('unavailable'); });
    assert.equal(job().attempts, i);
    assert.ok(job().due > Date.now() / 1000);
    assert.equal(job().state, i === 5 ? 'review' : 'queued');
  }
  assert.equal(row('papers').has_pdf, 0);
});

test('a two-page archival notice qualifies only when both footers match the source', async () => {
  for (const source of [digest, '0'.repeat(64)]) {
    const { env, dispatch, job } = setup({
      file: await archival(true, 2, source), before: 'UPDATE paper_versions SET pdf_pages=2',
    });
    await consumeSciScapePdf(env, id, await dispatch(), rendered);
    assert.equal(job().state, source === digest ? 'done' : 'review');
  }
});

test('a damaged R2 write never becomes public', async t => {
  t.mock.method(console, 'error', () => {});
  const { env, dispatch, job, row, objects } = setup({ future: true, file: await archival(true) });
  env.PDF_BUCKET.put = (key, bytes) => objects.set(key, new Uint8Array(bytes.length));
  await consumeSciScapePdf(env, id, await dispatch(), rendered);
  assert.equal(job().state, 'queued');
  assert.equal(row('papers').pdf_r2_key, 'original');
  assert.equal(row('paper_versions').pdf_etag, 'pin');
});

test('the post-migration R2 pin backfill makes a legacy file eligible', async () => {
  const { db, job } = setup({
    file: await archival(true), before: 'UPDATE paper_versions SET pdf_etag=NULL',
  });
  assert.equal(job(), undefined);
  db.exec("UPDATE paper_versions SET pdf_etag='pin'");
  assert.equal(job().state, 'queued');
});
