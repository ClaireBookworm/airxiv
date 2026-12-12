import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { disclosedModels } from '../src/lib/sciscape-disclosure.ts';

// Match the Worker's extensionless TS imports while testing the real D1 ingest path.
const hooks = registerHooks({
  resolve(name, context, next) {
    return next(name.startsWith('.') && !name.endsWith('.ts') ? name + '.ts' : name, context);
  },
});
const { publication, syncSciScape } = await import('../src/db/sciscape-sync.ts');
hooks.deregister();

const now = new Date('2026-12-12T12:00:00Z');
const account = { id: 'example', type: 'github' };
const record = {
  id: 'a'.repeat(64), accepted_at: '2026-12-12T11:15:30.123456+00:00', revoked: false,
  title: 'Research paper', abstract: 'A result.', keywords: ['Astronomy'],
  categories: [{ scheme: 'arxiv', code: 'astro-ph.EP' }], admission_accounts: [account],
  publisher_names: [{ account, name: 'A. Researcher' }, { account: { ...account, id: 'other' }, name: 'B' }],
};

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const name of readdirSync('migrations').filter(s => s.endsWith('.sql')).sort()) {
    db.exec(readFileSync('migrations/' + name, 'utf8'));
  }
  db.exec("UPDATE sciscape_sync SET recent_time='2026-12-11T00:00:00Z'");
  function prepare(sql, args = []) {
    const stmt = db.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
      first: () => stmt.get(...args),
      all: () => ({ results: stmt.all(...args) }),
      run: () => ({ meta: stmt.run(...args) }),
    };
  }
  const env = { DB: { prepare, async batch(statements) {
    db.exec('BEGIN');
    try {
      const out = statements.map(s => s.run());
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } } };
  const row = table => db.prepare('SELECT * FROM ' + table).get();
  const tick = ({ recent = [], sweep = [], details = recent, missing = 404, date = now } = {}) =>
    syncSciScape(env, async url => {
      const parsed = new URL(url);
      assert.equal(parsed.origin, 'https://sciscape.io');
      if (parsed.pathname.startsWith('/p/')) return new Response(null, { status: missing });
      assert.equal(parsed.pathname, '/api/catalog/publications');
      const q = parsed.searchParams;
      if (q.get('id')?.startsWith('in.')) return Response.json(details);
      if (q.get('order') === 'id.asc') return Response.json(sweep);
      const c = row('sciscape_sync');
      if (c.recent_id) assert.equal(q.get('or'), `(accepted_at.gt.${c.recent_time},and(accepted_at.eq.${c.recent_time},id.gt.${c.recent_id}))`);
      return Response.json(recent);
    }, date);
  return { db, env, row, tick };
}

test('recent and nightly overlap creates one native ID, one PDF job and a searchable paper', async t => {
  const { tick, row, db } = fixture(t);
  await tick({ recent: [record], sweep: [record] });
  const paper = row('papers');
  assert.equal(paper.id, 'ai-rxiv/2612.00001');
  assert.equal(paper.source, 'sciscape');
  assert.equal(paper.source_id, record.id);
  assert.equal(paper.license_uri, '');
  assert.equal(paper.authors_json, '[{"name":"A. Researcher"}]');
  assert.equal(paper.ai_models_json, '[]');
  assert.equal(row('paper_versions').authors_json, paper.authors_json);
  assert.equal(row('sciscape_pdf_jobs').digest, record.id);
  assert.equal(row('sciscape_pdf_jobs').backfill, 0);
  assert.equal(row('sciscape_sync').recent_time, record.accepted_at);
  assert.equal(db.prepare("SELECT count(*) n FROM papers_fts WHERE papers_fts MATCH 'Researcher'").get().n, 1);
  db.exec("UPDATE papers SET title='Local edit',submitter_user_id='owner'");
  await tick({ recent: [{ ...record, id: 'b'.repeat(64) }], sweep: [record] });
  assert.equal(db.prepare('SELECT count(*) n FROM papers').get().n, 2);
  assert.equal(db.prepare('SELECT title FROM papers WHERE source_id=?').get(record.id).title, 'Local edit');
  assert.throws(() => db.prepare("UPDATE papers SET source_id=?").run(record.id), /UNIQUE/);
});

test('no inferred subject, author or model and no campaigns, workflows or revoked signers', () => {
  const article = publication({ ...record, categories: [], publisher_names: [] });
  assert.deepEqual(article.authors, []);
  assert.deepEqual(article.aiModels, []);
  assert.deepEqual(article.categories, ['unclassified']);
  for (const [scheme, code] of [['sciscape','campaign'],['sci-campaign','charter'],['sciscape','workflow'],
    ['sciscape','landscape-submission']]) {
    assert.equal(publication({ ...record, categories: [...record.categories, { scheme, code }] }), null);
  }
  assert.equal(publication({ ...record, revoked: true }), null);
});

test('a late record is recovered in a sweep and catalog outages cannot remove it', async t => {
  const { env, tick, row } = fixture(t);
  await tick({ sweep: [record], details: [record] });
  assert.equal(row('papers').source_id, record.id);
  await assert.rejects(syncSciScape(env, async () => new Response(null, { status: 503 }), now), /503/);
  assert.equal(row('sciscape_sync').lease, null);
  assert.equal(row('sciscape_sync').scan_id, record.id);
  await tick();
  assert.equal(row('sciscape_sync').completed, '2026-12-12');
  assert.equal(row('papers').status, 'published');
});

test('missed detail is retried without advancing away from an unimported digest', async t => {
  const { db, tick, row } = fixture(t);
  await tick({ recent: [record], details: [] });
  assert.equal(row('papers'), undefined);
  assert.equal(row('sciscape_catalog').state, 'pending');
  db.exec('UPDATE sciscape_catalog SET retry_after=0');
  await tick({ details: [record] });
  assert.equal(row('papers').source_id, record.id);
});

test('a completed sweep requires an explicit block to hide an absent record', async t => {
  const { db, tick, row } = fixture(t);
  await tick({ recent: [record], sweep: [record] });
  await tick();
  const date = new Date('2026-12-13T00:00:00Z');
  await tick({ date, sweep: [{ ...record, id: 'b'.repeat(64), revoked: true }] });
  await tick({ date, missing: 404 });
  assert.equal(row('papers').status, 'published');
  assert.equal(row('sciscape_catalog').state, 'missing');
  db.exec('UPDATE sciscape_catalog SET retry_after=0');
  await tick({ date, missing: 410 });
  assert.equal(row('papers').status, 'rejected');
  assert.equal(row('sciscape_pdf_sources'), undefined);
  await tick({ date: new Date('2026-12-14T00:00:00Z'), sweep: [record] });
  assert.equal(row('papers').status, 'rejected');
  assert.equal(row('sciscape_catalog').state, 'blocked');
  assert.equal(row('category_day_counts').paper_count, 0);
  assert.equal(db.prepare("SELECT n FROM home_rollup WHERE kind='source' AND key='sciscape'").get().n, 0);
});

test('key revocations leave claimed and versioned papers intact', async t => {
  for (const change of ['', "UPDATE papers SET submitter_user_id='owner'", 'UPDATE papers SET latest_version=2']) {
    const { db, tick, row } = fixture(t);
    await tick({ recent: [record] });
    if (change) db.exec(change);
    await tick({ sweep: [{ ...record, revoked: true }] });
    assert.equal(row('papers').status, change ? 'published' : 'rejected');
    assert.equal(row('sciscape_catalog').state, 'revoked');
  }
});

test('only the model field in a doubly verified disclosure can supply names', async () => {
  const sha = b => createHash('sha256').update(b).digest('hex');
  const file = JSON.stringify({ agents: [{ tool: 'Codex' }, { model: 'GPT-6' }, { model: 'gpt-6' }, { model: 'unknown' }] });
  const manifest = JSON.stringify({ files: { 'files/sciscape/agents.json': { sha256: sha(file), bytes: file.length } } });
  const id = sha(manifest);
  const sources = ['https://raw.githubusercontent.com/example/archive/main/sci/archive.json'];
  const read = (value = file) => async url => new Response(url.endsWith('manifest.json') ? manifest : value);
  assert.deepEqual(await disclosedModels(id, sources, read()), ['GPT-6']);
  assert.deepEqual(await disclosedModels('0'.repeat(64), sources, read()), []);
  assert.deepEqual(await disclosedModels(id, sources, read(file.replace('GPT-6', 'Grok4'))), []);
  let calls = 0;
  assert.deepEqual(await disclosedModels(id, ['https://example.com/archive.json'], async () => calls++), []);
  assert.equal(calls, 0);
});

test('the lease skips overlapping runs and recovers after an interrupted acknowledgement', async t => {
  const { db, tick, row } = fixture(t);
  db.exec("UPDATE sciscape_sync SET lease='busy',expires=unixepoch()+60");
  await tick({ recent: [record] });
  assert.equal(row('papers'), undefined);
  db.exec("UPDATE sciscape_sync SET expires=0");
  await tick({ recent: [record] });
  db.exec("UPDATE sciscape_catalog SET state='pending'");
  await tick();
  assert.equal(row('sciscape_catalog').state, 'imported');
  assert.equal(row('id_counters').last_seq, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM sciscape_pdf_jobs').get().n, 1);
});

test('malformed pages cannot advance a cursor and incomplete metadata goes to review', async t => {
  const { tick, row } = fixture(t);
  await assert.rejects(tick({ recent: [{ ...record, id: 'invalid' }] }), /Invalid SciScape/);
  assert.equal(row('sciscape_sync').recent_id, '');
  await tick({ recent: [{ ...record, title: ' ' }] });
  assert.equal(row('sciscape_catalog').state, 'review');
  assert.equal(row('papers'), undefined);
});

test('bounded range reads recover a verified ZIP member and refuse invalid bytes and redirects', async () => {
  const sha = b => createHash('sha256').update(b).digest('hex');
  const name = Buffer.from('files/sciscape/agents.json');
  const file = Buffer.from(JSON.stringify({ agents: [{ model: 'gpt-6.2-astra' }] }));
  const manifest = JSON.stringify({ files: { [name]: { sha256: sha(file), bytes: file.length } } });
  const sources = ['https://raw.githubusercontent.com/example/archive/main/sci/archive.json'];
  const compressed = deflateRawSync(file);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(name.length, 26);
  const directory = Buffer.alloc(46);
  directory.writeUInt32LE(0x02014b50);
  directory.writeUInt32LE(compressed.length, 20);
  directory.writeUInt16LE(name.length, 28);
  directory.writeUInt32LE(200000, 42);
  const zip = Buffer.concat([Buffer.alloc(200000), local, name, compressed, directory, name]);
  const ranges = [];
  const request = async (url, { headers }) => {
    if (url.endsWith('manifest.json')) return new Response(manifest);
    if (url.endsWith('agents.json')) return new Response(null, { status: 404 });
    const [start, end] = headers.Range.slice(6).split('-').map(Number);
    ranges.push(end - start + 1);
    return new Response(zip.subarray(start, end + 1), { status: 206, headers: {
      'Content-Range': 'bytes ' + start + '-' + end + '/' + zip.length,
    } });
  };
  assert.deepEqual(await disclosedModels(sha(manifest), sources, request), ['gpt-6.2-astra']);
  assert.deepEqual(ranges, [1, 131072, zip.length - 200000]);
  zip.fill(0, 200000 + 30 + name.length, 200000 + 30 + name.length + compressed.length);
  assert.deepEqual(await disclosedModels(sha(manifest), sources, request), []);
  let calls = 0;
  assert.deepEqual(await disclosedModels(sha(manifest), sources, async () => {
    calls++;
    return Response.redirect('https://example.com/file', 302);
  }), []);
  assert.equal(calls, 1);
});
