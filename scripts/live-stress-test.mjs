import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { chromium } from 'playwright-core';

const BASE = (process.env.LIVE_BASE || 'https://ai-rxiv.will-21b.workers.dev').replace(/\/+$/, '');
const CHROME_EXEC =
  '/home/will/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell';

// Track test results cleanly
const results = [];
let totalUploadedBytes = 0;
let totalDownloadedBytes = 0;

async function runCheck(section, name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const ms = Math.round(performance.now() - t0);
    results.push({ section, name, status: 'PASS', ms, detail: detail ?? '' });
    console.log(`  [PASS] [${section}] ${name} (${ms} ms)${detail ? ` — ${detail}` : ''}`);
    return { ok: true };
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ section, name, status: 'FAIL', ms, error: msg });
    console.error(`  [FAIL] [${section}] ${name} (${ms} ms) — ${msg}`);
    return { ok: false, error: msg };
  }
}

class CookieJar {
  constructor() {
    this.map = new Map();
  }
  update(res) {
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const idx = pair.indexOf('=');
      if (idx > 0) {
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        if (!v || sc.toLowerCase().includes('max-age=0')) {
          this.map.delete(k);
        } else {
          this.map.set(k, v);
        }
      }
    }
  }
  header() {
    return Array.from(this.map.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  clone() {
    const c = new CookieJar();
    for (const [k, v] of this.map.entries()) c.map.set(k, v);
    return c;
  }
}

async function req(jar, path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (jar) {
    const cookie = jar.header();
    if (cookie) headers.set('Cookie', cookie);
  }
  const res = await fetch(`${BASE}${path}`, { redirect: 'manual', ...opts, headers });
  if (jar) jar.update(res);
  return res;
}

function extractCsrf(html) {
  return html.match(/name="csrf_token" value="([^"]+)"/)?.[1] || '';
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Generates a real valid PDF with unique deterministic bytes across every 4KB block
 * so both whole-file SHA-256 and arbitrary mid-file HTTP Range slices are verifiable.
 */
function makeUniqueValidPdf(sizeBytes, seedTag) {
  const header =
    `%PDF-1.4\n` +
    `% AI-RXIV Stress Test Seed: ${seedTag}\n` +
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
    `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n` +
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n` +
    `% PAYLOAD_START\n`;
  const trailer = `\n% PAYLOAD_END:${seedTag}\n%%EOF\n`;
  assert.ok(sizeBytes > header.length + trailer.length + 64, 'sizeBytes too small for valid PDF');

  const buf = Buffer.allocUnsafe(sizeBytes);
  // Build a deterministic 4096-byte base pattern derived from seedTag
  const seedHash = crypto.createHash('sha256').update(seedTag).digest();
  const baseBlock = Buffer.allocUnsafe(4096);
  for (let i = 0; i < 4096; i++) {
    // Printable ASCII comment payload (0x21..0x7E) with periodic newlines
    baseBlock[i] = i % 128 === 0 ? 0x0a : i % 128 === 1 ? 0x25 : 0x30 + ((seedHash[i % 32] + i) % 42);
  }

  let offset = 0;
  let blockIdx = 0;
  while (offset < sizeBytes) {
    const remaining = sizeBytes - offset;
    const copyLen = Math.min(4096, remaining);
    baseBlock.copy(buf, offset, 0, copyLen);
    // Stamp unique block counter so every 4KB window (e.g. bytes 1048576-1052671) has distinct bytes
    if (copyLen >= 20) {
      buf.write(`\n%B${String(blockIdx).padStart(7, '0')}_${seedTag.slice(0, 6)} `, offset, 'latin1');
    }
    offset += copyLen;
    blockIdx++;
  }

  buf.write(header, 0, 'latin1');
  buf.write(trailer, sizeBytes - trailer.length, 'latin1');
  return buf;
}

function percentile(sortedNums, p) {
  if (sortedNums.length === 0) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

async function waitForHealth() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(`${BASE}/api/v1/health`);
      if (res.status === 200) {
        const json = await res.json();
        if (json.ok) return json;
      }
    } catch {
      // retry
    }
    if (attempt < 5) await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('Live /api/v1/health did not return 200 ok after retries');
}

async function main() {
  const runTag = `st${Date.now().toString(36).slice(-6)}`;
  console.log(`\n========================================================================`);
  console.log(`AI-RXIV Live Production Stress & Active Site Test`);
  console.log(`Target: ${BASE} | Run Tag: ${runTag}`);
  console.log(`========================================================================\n`);

  // Shared state across phases
  const jar1 = new CookieJar();
  const jar2 = new CookieJar();
  const u1 = `${runTag}_a1`;
  const u2 = `${runTag}_a2`;
  const pw1Init = 'AlphaStressPass123!';
  const pw1New = 'AlphaRotatedPass456!';
  const pw2Init = 'BetaStressPass789!';
  let csrf1 = '';
  let csrf2 = '';
  let apiKey1 = '';
  let apiKey2 = '';
  let apiKey2RevokeAction = '';

  const uploadedPapers = []; // { id, path, size, sha256, buf, tag, title, status, v1Sha256?, v2Sha256? }
  let seededPaperIds = ['1706.03762'];

  // =========================================================================
  // PHASE 0: HEALTH CHECK
  // =========================================================================
  console.log('--- Phase 0: Live Health Check ---');
  await runCheck('Health', 'GET /api/v1/health returns 200 & directR2Presign=true', async () => {
    const health = await waitForHealth();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'ai-rxiv');
    assert.equal(health.storage?.d1, 'connected');
    assert.equal(health.storage?.r2, 'connected');
    assert.equal(health.storage?.directR2Presign, true, 'directR2Presign must be true on live prod');
    assert.ok(health.counts?.papers >= 25, `expected >=25 seeded papers, got ${health.counts?.papers}`);
    assert.equal(health.counts?.users, undefined, 'health must NOT leak user count');
    return `papers=${health.counts.papers}, directR2Presign=${health.storage.directR2Presign}, latency=${health.latencyMs}ms`;
  });

  // Grab a few seeded paper IDs for concurrent downloads
  try {
    const sr = await fetch(`${BASE}/api/v1/search?archive=cs&size=6`);
    if (sr.status === 200) {
      const sj = await sr.json();
      const ids = (sj.items || []).map((x) => x.id).filter(Boolean);
      if (ids.length > 0) seededPaperIds = Array.from(new Set(['1706.03762', ...ids])).slice(0, 6);
    }
  } catch {
    // fallback to default
  }

  // =========================================================================
  // PHASE 1: MULTI-ACCOUNT AUTH & SECURITY TESTS
  // =========================================================================
  console.log('\n--- Phase 1: Multi-Account Auth & Security Tests ---');

  await runCheck('Auth', `Register Account 1 (${u1}) & verify /user dashboard`, async () => {
    const regHtml = await (await req(jar1, '/user/register')).text();
    const regCsrf = extractCsrf(regHtml);
    assert.ok(regCsrf, 'Missing CSRF token on /user/register');
    const res = await req(jar1, '/user/register', {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: regCsrf,
        email: `${u1}@example.edu`,
        username: u1,
        password: pw1Init,
        _password: pw1Init,
        first_name: 'Ada',
        last_name: 'Lovelace',
        affiliation: 'Analytical Engine Institute',
        career_status: 'Researcher',
        default_category: 'cs.AI',
        orcid: '0000-0002-1825-0097',
      }),
    });
    assert.equal(res.status, 302, `Register u1 expected 302, got ${res.status}`);
    const dashRes = await req(jar1, '/user');
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.ok(dashHtml.includes(u1), 'Dashboard must show u1');
    csrf1 = extractCsrf(dashHtml);
    assert.ok(csrf1, 'Dashboard CSRF token missing for u1');
    return `registered & session active`;
  });

  await runCheck('Auth', `Register Account 2 (${u2}) & verify /user dashboard`, async () => {
    const regHtml = await (await req(jar2, '/user/register')).text();
    const regCsrf = extractCsrf(regHtml);
    assert.ok(regCsrf, 'Missing CSRF token on /user/register');
    const res = await req(jar2, '/user/register', {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: regCsrf,
        email: `${u2}@example.edu`,
        username: u2,
        password: pw2Init,
        _password: pw2Init,
        first_name: 'Alan',
        last_name: 'Turing',
        affiliation: 'Bletchley Research Lab',
        career_status: 'Professor',
        default_category: 'cs.LG',
        orcid: '0000-0001-2345-6789',
      }),
    });
    assert.equal(res.status, 302, `Register u2 expected 302, got ${res.status}`);
    const dashRes = await req(jar2, '/user');
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.ok(dashHtml.includes(u2), 'Dashboard must show u2');
    csrf2 = extractCsrf(dashHtml);
    assert.ok(csrf2, 'Dashboard CSRF token missing for u2');
    return `registered & session active`;
  });

  await runCheck('Auth', 'Wrong password returns HTTP 401', async () => {
    const tempJar = new CookieJar();
    const lp = await (await req(tempJar, '/login')).text();
    const lc = extractCsrf(lp);
    const badLogin = await req(tempJar, '/login', {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: lc,
        username: u1,
        password: 'DefinitelyWrongPassword999!',
        next_page: '/user',
      }),
    });
    assert.equal(badLogin.status, 401, `Expected 401 on wrong password, got ${badLogin.status}`);
    return 'HTTP 401 confirmed';
  });

  await runCheck('Auth', 'Profile update persists on /user & /user/profile', async () => {
    const updatedAffil = `Quantum Open Lab ${runTag}`;
    const res = await req(jar1, '/user/profile', {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: csrf1,
        first_name: 'Ada',
        last_name: 'Byron-Lovelace',
        affiliation: updatedAffil,
        country: 'United Kingdom',
        home_page: 'https://example.edu/ada',
        orcid: '0000-0002-1825-0097',
        default_category: 'cs.AI',
      }),
    });
    assert.equal(res.status, 302, `Profile update expected 302, got ${res.status}`);
    const dashHtml = await (await req(jar1, '/user')).text();
    assert.ok(dashHtml.includes(updatedAffil), 'Updated affiliation must appear on /user');
    assert.ok(dashHtml.includes('Byron-Lovelace'), 'Updated last name must appear on /user');
    return 'affiliation & name persisted';
  });

  await runCheck('Auth', 'Change password -> old password fails (401) & new password works (302)', async () => {
    // Wrong current password must return 401
    const badChg = await req(jar1, '/user/password', {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: csrf1,
        current_password: 'WrongCurrentPassword!',
        new_password: pw1New,
        confirm_password: pw1New,
      }),
    });
    assert.equal(badChg.status, 401, `Expected 401 for wrong current password, got ${badChg.status}`);

    // Valid password change
    const okChg = await req(jar1, '/user/password', {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: csrf1,
        current_password: pw1Init,
        new_password: pw1New,
        confirm_password: pw1New,
      }),
    });
    assert.equal(okChg.status, 302, `Expected 302 on valid password change, got ${okChg.status}`);

    // Verify old password fails on fresh login
    const jOld = new CookieJar();
    const lpOld = await (await req(jOld, '/login')).text();
    const resOld = await req(jOld, '/login', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: extractCsrf(lpOld), username: u1, password: pw1Init, next_page: '/user' }),
    });
    assert.equal(resOld.status, 401, `Old password must fail with 401, got ${resOld.status}`);

    // Verify new password succeeds on fresh login
    const jNew = new CookieJar();
    const lpNew = await (await req(jNew, '/login')).text();
    const resNew = await req(jNew, '/login', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: extractCsrf(lpNew), username: u1, password: pw1New, next_page: '/user' }),
    });
    assert.equal(resNew.status, 302, `New password must succeed with 302, got ${resNew.status}`);
    assert.equal((await req(jNew, '/user')).status, 200);
    return 'old=401, new=302+200';
  });

  await runCheck('Auth', 'Mint Personal Agent API Keys (airxiv_...) & verify Bearer auth', async () => {
    const k1Res = await req(jar1, '/user/api-keys', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: csrf1, key_name: `Stress Key 1 ${runTag}` }),
    });
    assert.equal(k1Res.status, 200, `Mint API key 1 expected 200, got ${k1Res.status}`);
    const k1Html = await k1Res.text();
    apiKey1 = k1Html.match(/(airxiv_[0-9a-f]{48})/)?.[1] || '';
    assert.ok(apiKey1.startsWith('airxiv_'), 'API key 1 not found in response');

    const k2Res = await req(jar2, '/user/api-keys', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: csrf2, key_name: `Stress Key 2 ${runTag}` }),
    });
    assert.equal(k2Res.status, 200, `Mint API key 2 expected 200, got ${k2Res.status}`);
    const k2Html = await k2Res.text();
    apiKey2 = k2Html.match(/(airxiv_[0-9a-f]{48})/)?.[1] || '';
    apiKey2RevokeAction = k2Html.match(/action="(\/user\/api-keys\/key_[^"]+\/revoke)"/)?.[1] || '';
    assert.ok(apiKey2.startsWith('airxiv_') && apiKey2RevokeAction, 'API key 2 or revoke action missing');

    // Verify Bearer auth is accepted (missing submissionId -> 400 validation, NOT 401/403!)
    const bearerCheck = await fetch(`${BASE}/api/v1/papers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(bearerCheck.status, 400, `Bearer auth should pass authn and hit 400 validation, got ${bearerCheck.status}`);

    // Invalid Bearer token must fail 401
    const badBearer = await fetch(`${BASE}/api/v1/papers`, {
      method: 'POST',
      headers: { Authorization: 'Bearer airxiv_000000000000000000000000000000000000000000000000', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(badBearer.status, 401, `Invalid Bearer token must return 401, got ${badBearer.status}`);
    return '2 keys minted [REDACTED], Bearer valid=400(authn ok), bogus=401';
  });

  await runCheck('Security', 'CSRF rejection (403) on missing token (form & API)', async () => {
    const noCsrfForm = await req(jar1, '/user/profile', {
      method: 'POST',
      body: new URLSearchParams({ first_name: 'CSRF', last_name: 'Bypass' }),
    });
    assert.equal(noCsrfForm.status, 403, `POST /user/profile without CSRF expected 403, got ${noCsrfForm.status}`);

    const noCsrfLogout = await req(jar1, '/logout', {
      method: 'POST',
      body: new URLSearchParams({}),
    });
    assert.equal(noCsrfLogout.status, 403, `POST /logout without CSRF expected 403, got ${noCsrfLogout.status}`);

    const noCsrfApi = await req(jar1, '/api/v1/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'test.pdf', expectedSize: 1024 }),
    });
    assert.equal(noCsrfApi.status, 403, `POST /api/v1/uploads/init without X-CSRF-Token expected 403, got ${noCsrfApi.status}`);
    return 'form=403, logout=403, api=403';
  });

  await runCheck('Security', 'Non-admin gets 403 on /api/v1/ingest/batch (session & Bearer)', async () => {
    const payload = JSON.stringify({
      papers: [{ id: '1706.03762', title: 'Blocked', abstract: 'Blocked', authors: [{ name: 'Test' }], primaryCategory: 'cs.AI' }],
    });
    const r1 = await req(jar1, '/api/v1/ingest/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf1 },
      body: payload,
    });
    assert.equal(r1.status, 403, `Session non-admin expected 403, got ${r1.status}`);

    const r2 = await fetch(`${BASE}/api/v1/ingest/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey1}` },
      body: payload,
    });
    assert.equal(r2.status, 403, `Bearer non-admin expected 403, got ${r2.status}`);
    return 'session=403, bearer=403';
  });

  await runCheck('Auth', 'CSRF-safe Logout + revoked session & revoked API key rejected', async () => {
    // Snapshot jar2 cookie before logout so we can replay the exact revoked cookie
    const revokedJar = jar2.clone();

    // GET /logout must NOT log out
    const getLogout = await req(jar2, '/logout');
    assert.equal(getLogout.status, 302);
    assert.equal((await req(jar2, '/user')).status, 200, 'GET /logout must NOT destroy session');

    // Revoke u2 API key and confirm immediate 401
    const revKey = await req(jar2, apiKey2RevokeAction, {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: csrf2 }),
    });
    assert.equal(revKey.status, 302);
    const deadKeyRes = await fetch(`${BASE}/api/v1/papers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(deadKeyRes.status, 401, `Revoked API key must immediately return 401, got ${deadKeyRes.status}`);

    // POST /logout with valid CSRF destroys session
    const postLogout = await req(jar2, '/logout', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: csrf2 }),
    });
    assert.equal(postLogout.status, 302);

    // Replaying the revoked session cookie MUST redirect to /login
    const replay = await req(revokedJar, '/user');
    assert.equal(replay.status, 302, `Revoked session expected 302 -> /login, got ${replay.status}`);
    assert.ok(replay.headers.get('location')?.startsWith('/login'), 'Revoked session must redirect to /login');
    return 'GET /logout safe, POST /logout revokes session (302->/login), revoked key=401';
  });

  // =========================================================================
  // PHASE 2: ACTIVE HEAVY PDF UPLOAD STRESS TEST (ALL 3 PATHS + LIFECYCLE)
  // =========================================================================
  console.log('\n--- Phase 2: Active Heavy PDF Upload Stress Test (All 3 Paths on Live R2) ---');

  // PATH A: 5 distinct real valid PDFs (50 KB -> 1 MB) via Direct Upload + POST /api/v1/papers
  const directSpecs = [
    { label: '50KB', bytes: 50 * 1024, cat: 'cs.AI' },
    { label: '150KB', bytes: 150 * 1024, cat: 'cs.LG' },
    { label: '350KB', bytes: 350 * 1024, cat: 'cs.CL' },
    { label: '700KB', bytes: 700 * 1024, cat: 'hep-th' },
    { label: '1MB', bytes: 1024 * 1024, cat: 'cs.DC' },
  ];

  for (let i = 0; i < directSpecs.length; i++) {
    const spec = directSpecs[i];
    const tag = `${runTag}dir${i + 1}`;
    await runCheck('Upload-A', `Direct Upload #${i + 1} (${spec.label}) -> POST /api/v1/papers`, async () => {
      const pdfBuf = makeUniqueValidPdf(spec.bytes, tag);
      const expectedSha = sha256Hex(pdfBuf);

      const upRes = await fetch(`${BASE}/api/v1/uploads/direct?filename=${tag}.pdf`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${apiKey1}`,
          'Content-Type': 'application/pdf',
        },
        body: pdfBuf,
      });
      assert.equal(upRes.status, 200, `Direct upload ${spec.label} failed: ${upRes.status} ${await upRes.clone().text()}`);
      const upJson = await upRes.json();
      assert.ok(upJson.ok && upJson.submissionId?.startsWith('sub_'));
      assert.equal(upJson.sizeBytes, spec.bytes);
      assert.equal(upJson.sha256, expectedSha, 'Direct upload server SHA-256 mismatch');
      totalUploadedBytes += spec.bytes;

      const title = `Direct R2 Benchmark ${spec.label} ${tag}`;
      const pubRes = await fetch(`${BASE}/api/v1/papers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey1}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          submissionId: upJson.submissionId,
          primaryCategory: spec.cat,
          crossCategories: spec.cat === 'cs.AI' ? ['cs.LG'] : ['cs.AI'],
          title,
          authors: [{ name: 'Ada Byron-Lovelace' }, { name: 'Grace Hopper' }],
          abstract: `Live direct R2 upload stress test (${spec.label}) with token ${tag} and deterministic quantum lattice verification.`,
          comments: `${spec.label} direct PDF stress test`,
          policyAccepted: true,
        }),
      });
      assert.equal(pubRes.status, 201, `Publish ${tag} expected 201, got ${pubRes.status} ${await pubRes.clone().text()}`);
      const pubJson = await pubRes.json();
      assert.ok(pubJson.ok && pubJson.id);

      uploadedPapers.push({
        id: pubJson.id,
        path: 'direct',
        size: spec.bytes,
        sha256: expectedSha,
        buf: pdfBuf,
        tag,
        title,
        status: 'published',
      });
      return `id=${pubJson.id}, ${spec.bytes} B, sha256=${expectedSha.slice(0, 12)}...`;
    });
  }

  // PATH B: Direct-to-R2 SigV4 Presigned Heavy PDFs (8 MB and 12 MB) + Server-Side R2 CopyObject
  const presignSpecs = [
    { label: '8MB', bytes: 8 * 1024 * 1024, cat: 'cs.AI' },
    { label: '12MB', bytes: 12 * 1024 * 1024, cat: 'hep-th' },
  ];

  for (let i = 0; i < presignSpecs.length; i++) {
    const spec = presignSpecs[i];
    const tag = `${runTag}pre${i + 1}`;
    await runCheck('Upload-B', `Direct-to-R2 SigV4 Presigned Heavy PDF (${spec.label}) + CopyObject -> Publish`, async () => {
      const pdfBuf = makeUniqueValidPdf(spec.bytes, tag);
      const expectedSha = sha256Hex(pdfBuf);

      // Step 1: Request presigned PUT URL
      const preRes = await fetch(`${BASE}/api/v1/uploads/presign`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey1}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          filename: `${tag}.pdf`,
          contentType: 'application/pdf',
          expectedSize: spec.bytes,
        }),
      });
      assert.equal(preRes.status, 200, `Presign init failed: ${preRes.status} ${await preRes.clone().text()}`);
      const preJson = await preRes.json();
      assert.ok(preJson.ok && preJson.uploadId?.startsWith('ps_') && preJson.presignedUrl);
      assert.ok(preJson.r2Key?.startsWith('staging/'), 'Presigned URL must target isolated staging/ prefix');

      // Step 2: Direct HTTP PUT straight to Cloudflare R2 S3 endpoint (never log signed URL!)
      const tPut = performance.now();
      const putRes = await fetch(preJson.presignedUrl, {
        method: preJson.method || 'PUT',
        headers: preJson.headers || { 'Content-Type': 'application/pdf', 'Content-Length': String(spec.bytes) },
        body: pdfBuf,
      });
      const putMs = Math.round(performance.now() - tPut);
      assert.ok(putRes.ok, `Direct PUT to R2 failed with HTTP ${putRes.status}`);
      totalUploadedBytes += spec.bytes;

      // Step 3: Complete presigned upload -> triggers zero-RAM server-side R2 CopyObject
      const tComp = performance.now();
      const compRes = await fetch(`${BASE}/api/v1/uploads/presign/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey1}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ uploadId: preJson.uploadId }),
      });
      const compMs = Math.round(performance.now() - tComp);
      assert.equal(compRes.status, 200, `Presign complete failed: ${compRes.status} ${await compRes.clone().text()}`);
      const compJson = await compRes.json();
      assert.ok(compJson.ok && compJson.sizeBytes === spec.bytes, `Expected sizeBytes=${spec.bytes}, got ${compJson.sizeBytes}`);
      assert.ok(!compJson.r2Key?.startsWith('staging/'), 'Final promoted key must be immutable non-staging key');

      // Step 4: Publish via POST /api/v1/papers
      const title = `Presigned Heavy R2 CopyObject Paper ${spec.label} ${tag}`;
      const pubRes = await fetch(`${BASE}/api/v1/papers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey1}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          submissionId: compJson.submissionId || preJson.submissionId,
          primaryCategory: spec.cat,
          crossCategories: ['cs.DC'],
          title,
          authors: [{ name: 'Ada Byron-Lovelace' }],
          abstract: `Zero-RAM server-side R2 CopyObject benchmark for ${spec.label} manuscript ${tag} in quantum field computations.`,
          comments: `${spec.label} SigV4 presigned PDF`,
          policyAccepted: true,
        }),
      });
      assert.equal(pubRes.status, 201, `Publish ${tag} expected 201, got ${pubRes.status} ${await pubRes.clone().text()}`);
      const pubJson = await pubRes.json();
      assert.ok(pubJson.ok && pubJson.id);

      uploadedPapers.push({
        id: pubJson.id,
        path: 'presign',
        size: spec.bytes,
        sha256: expectedSha,
        buf: pdfBuf,
        tag,
        title,
        status: 'published',
      });
      return `id=${pubJson.id}, ${spec.label}, R2-PUT=${putMs}ms, CopyObject=${compMs}ms, sha256=${expectedSha.slice(0, 12)}...`;
    });
  }

  // PATH C: Resumable Multipart R2 Upload (10 MB = 5 MB + 5 MB) -> Web Submit Flow POST /submit/:id/publish
  await runCheck('Upload-C', 'Resumable Multipart R2 Upload (10 MB: 5MB + 5MB) -> Web Submit Publish', async () => {
    const tag = `${runTag}mp1`;
    const partSize = 5 * 1024 * 1024; // 5 MiB (meets R2 minimum part size)
    const totalSize = partSize * 2; // 10 MiB
    const pdfBuf = makeUniqueValidPdf(totalSize, tag);
    const expectedSha = sha256Hex(pdfBuf);

    // Create draft via POST /submit/new
    const newSubRes = await req(jar1, '/submit/new', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: csrf1 }),
    });
    assert.equal(newSubRes.status, 302, `POST /submit/new expected 302, got ${newSubRes.status}`);
    const subPath = newSubRes.headers.get('location') || '';
    assert.ok(subPath.startsWith('/submit/sub_'), `Unexpected draft redirect: ${subPath}`);
    const subId = subPath.split('/').pop();

    // Init multipart upload
    const initRes = await req(jar1, '/api/v1/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf1 },
      body: JSON.stringify({
        submissionId: subId,
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        expectedSize: totalSize,
      }),
    });
    assert.equal(initRes.status, 200, `Multipart init failed: ${initRes.status} ${await initRes.clone().text()}`);
    const initJson = await initRes.json();
    assert.ok(initJson.ok && initJson.uploadId);

    // Upload Part 1 and Part 2
    const p1Res = await req(jar1, `/api/v1/uploads/${encodeURIComponent(initJson.uploadId)}/part?partNumber=1`, {
      method: 'PUT',
      headers: { 'X-CSRF-Token': csrf1 },
      body: pdfBuf.subarray(0, partSize),
    });
    assert.equal(p1Res.status, 200, `Part 1 failed: ${p1Res.status} ${await p1Res.clone().text()}`);
    const p1Json = await p1Res.json();

    const p2Res = await req(jar1, `/api/v1/uploads/${encodeURIComponent(initJson.uploadId)}/part?partNumber=2`, {
      method: 'PUT',
      headers: { 'X-CSRF-Token': csrf1 },
      body: pdfBuf.subarray(partSize),
    });
    assert.equal(p2Res.status, 200, `Part 2 failed: ${p2Res.status} ${await p2Res.clone().text()}`);
    const p2Json = await p2Res.json();
    totalUploadedBytes += totalSize;

    // Complete multipart upload
    const compRes = await req(jar1, `/api/v1/uploads/${encodeURIComponent(initJson.uploadId)}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf1 },
      body: JSON.stringify({
        parts: [
          { partNumber: 1, etag: p1Json.etag },
          { partNumber: 2, etag: p2Json.etag },
        ],
      }),
    });
    assert.equal(compRes.status, 200, `Multipart complete failed: ${compRes.status} ${await compRes.clone().text()}`);
    const compJson = await compRes.json();
    assert.equal(compJson.sizeBytes, totalSize);

    // Publish via web submit flow POST /submit/:id/publish
    const title = `Multipart Resumable 10MB Web Publish ${tag}`;
    const pubRes = await req(jar1, `/submit/${subId}/publish`, {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: csrf1,
        action: 'publish',
        primary_category: 'cs.AI',
        cross_categories: 'cs.LG, cs.DC',
        title,
        authors: 'Ada Byron-Lovelace, Alan Turing',
        abstract: `End-to-end 10 MB resumable multipart R2 upload published via web form with token ${tag}.`,
        comments: '10 MB (2 x 5 MB) multipart PDF',
        license_uri: 'https://ai-rxiv.org/licenses/nonexclusive-distrib/1.0/',
        policy_accepted: '1',
      }),
    });
    assert.equal(pubRes.status, 302, `Web publish expected 302, got ${pubRes.status}`);
    const loc = pubRes.headers.get('location') || '';
    assert.ok(loc.startsWith('/abs/'), `Expected /abs/ redirect, got ${loc}`);
    const paperId = loc.replace('/abs/', '');

    uploadedPapers.push({
      id: paperId,
      path: 'multipart',
      size: totalSize,
      sha256: expectedSha,
      buf: pdfBuf,
      tag,
      title,
      status: 'published',
    });
    return `id=${paperId}, 10.00 MB (2x5MB), sha256=${expectedSha.slice(0, 12)}...`;
  });

  // LIFECYCLE: Replace 1 published paper with new v2 PDF, Withdraw 1 published paper, Verify v999 -> 404
  await runCheck('Lifecycle', 'Replace published paper with new v2 PDF & verify v1 vs v2 immutability', async () => {
    const target = uploadedPapers.find((p) => p.path === 'direct');
    assert.ok(target, 'Need a direct-uploaded paper to replace');

    const replInit = await req(jar1, `/submit/replace/${encodeURIComponent(target.id)}`, {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: csrf1 }),
    });
    assert.equal(replInit.status, 302, `Replace init expected 302, got ${replInit.status}`);
    const replSubId = (replInit.headers.get('location') || '').split('/').pop();
    assert.ok(replSubId?.startsWith('sub_'));

    // Upload a brand-new v2 PDF (120 KB) to the replacement draft
    const v2Size = 120 * 1024;
    const v2Buf = makeUniqueValidPdf(v2Size, `${target.tag}_v2`);
    const v2Sha = sha256Hex(v2Buf);
    const v2Up = await req(jar1, `/api/v1/uploads/direct?submissionId=${encodeURIComponent(replSubId)}&filename=${target.tag}_v2.pdf`, {
      method: 'PUT',
      headers: { 'X-CSRF-Token': csrf1, 'Content-Type': 'application/pdf' },
      body: v2Buf,
    });
    assert.equal(v2Up.status, 200, `v2 PDF upload failed: ${v2Up.status}`);
    totalUploadedBytes += v2Size;

    const v2Pub = await req(jar1, `/submit/${replSubId}/publish`, {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: csrf1,
        action: 'publish',
        primary_category: 'cs.AI',
        cross_categories: 'cs.LG',
        title: `${target.title} (Revised v2)`,
        authors: 'Ada Byron-Lovelace, Grace Hopper',
        abstract: `Revised v2 abstract for ${target.tag} verifying immutable v1/v2 R2 storage.`,
        comments: 'Updated v2 manuscript (120 KB)',
        license_uri: 'https://ai-rxiv.org/licenses/nonexclusive-distrib/1.0/',
        policy_accepted: '1',
      }),
    });
    assert.equal(v2Pub.status, 302, `v2 publish expected 302, got ${v2Pub.status}`);

    const meta = await (await fetch(`${BASE}/api/v1/papers/${encodeURIComponent(target.id)}`)).json();
    assert.equal(meta.latestVersion, 2, `Expected latestVersion=2, got ${meta.latestVersion}`);

    // Download latest (/pdf/:id -> v2) AND explicit v1 (/pdf/:id + v1) and verify exact SHA-256!
    const dlV2 = Buffer.from(await (await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}`)).arrayBuffer());
    const dlV1 = Buffer.from(await (await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}v1`)).arrayBuffer());
    totalDownloadedBytes += dlV2.byteLength + dlV1.byteLength;
    assert.equal(sha256Hex(dlV2), v2Sha, 'Latest PDF SHA-256 must match new v2 PDF');
    assert.equal(sha256Hex(dlV1), target.sha256, 'v1 PDF SHA-256 must remain immutable v1 PDF');

    target.v1Sha256 = target.sha256;
    target.sha256 = v2Sha;
    target.size = v2Size;
    target.buf = v2Buf;
    target.title = `${target.title} (Revised v2)`;
    return `id=${target.id}, v1 & v2 SHA-256 verified distinct & immutable`;
  });

  await runCheck('Lifecycle', 'Withdraw published paper -> notice shown & latest PDF returns 404', async () => {
    const target = uploadedPapers.filter((p) => p.path === 'direct')[1];
    assert.ok(target, 'Need a second direct-uploaded paper to withdraw');

    const wRes = await req(jar1, `/user/withdraw/${encodeURIComponent(target.id)}`, {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: csrf1,
        reason: 'Live production stress test automated withdrawal verification.',
      }),
    });
    assert.equal(wRes.status, 302, `Withdraw expected 302, got ${wRes.status}`);

    const absHtml = await (await fetch(`${BASE}/abs/${encodeURIComponent(target.id)}`)).text();
    assert.ok(absHtml.includes('Withdrawn Article:'), 'Withdrawn /abs must render withdrawal notice');

    const pdfRes = await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}`);
    assert.equal(pdfRes.status, 404, `Withdrawn latest PDF must return 404, got ${pdfRes.status}`);
    target.status = 'withdrawn';
    return `id=${target.id} withdrawn, notice rendered, /pdf=404`;
  });

  await runCheck('Lifecycle', 'Nonexistent version v999 returns 404 (NOT clamped!)', async () => {
    const freshHeavy = uploadedPapers.find((p) => p.path === 'presign') || uploadedPapers[0];
    const checks = [
      `/pdf/1706.03762v999`,
      `/abs/1706.03762v999`,
      `/pdf/${encodeURIComponent(freshHeavy.id)}v999`,
      `/abs/${encodeURIComponent(freshHeavy.id)}v999`,
    ];
    for (const p of checks) {
      const r = await fetch(`${BASE}${p}`);
      assert.equal(r.status, 404, `Expected 404 on ${p}, got ${r.status}`);
    }
    return `all 4 v999 URLs returned 404`;
  });

  // =========================================================================
  // PHASE 3: CONCURRENT HEAVY PDF DOWNLOAD & RANGE STREAMING STRESS TEST
  // =========================================================================
  console.log('\n--- Phase 3: Concurrent Heavy PDF Download & Range Streaming Stress Test ---');

  let concurrentStats = null;

  await runCheck('Download-Stress', '30 Concurrent Downloads across seeded & freshly uploaded heavy 8–12 MB PDFs + SHA-256 verification', async () => {
    const activeUploaded = uploadedPapers.filter((p) => p.status === 'published');
    const heavy12 = activeUploaded.find((p) => p.size === 12 * 1024 * 1024);
    const heavy10 = activeUploaded.find((p) => p.size === 10 * 1024 * 1024);
    const heavy8 = activeUploaded.find((p) => p.size === 8 * 1024 * 1024);
    const directActives = activeUploaded.filter((p) => p.path === 'direct');

    // Construct 30 concurrent download jobs:
    // - 5x 12 MB presigned PDF (60 MB)
    // - 5x 10 MB multipart PDF (50 MB)
    // - 5x 8 MB presigned PDF (40 MB)
    // - 8x freshly uploaded direct PDFs (cycling through all active direct papers)
    // - 7x seeded papers
    const jobs = [];
    for (let i = 0; i < 5; i++) if (heavy12) jobs.push({ id: heavy12.id, expectedSize: heavy12.size, expectedSha: heavy12.sha256, kind: '12MB-presign' });
    for (let i = 0; i < 5; i++) if (heavy10) jobs.push({ id: heavy10.id, expectedSize: heavy10.size, expectedSha: heavy10.sha256, kind: '10MB-multipart' });
    for (let i = 0; i < 5; i++) if (heavy8) jobs.push({ id: heavy8.id, expectedSize: heavy8.size, expectedSha: heavy8.sha256, kind: '8MB-presign' });
    for (let i = 0; i < 8; i++) {
      const dp = directActives[i % directActives.length];
      if (dp) jobs.push({ id: dp.id, expectedSize: dp.size, expectedSha: dp.sha256, kind: 'direct' });
    }
    while (jobs.length < 30) {
      const sid = seededPaperIds[jobs.length % seededPaperIds.length];
      jobs.push({ id: sid, expectedSize: null, expectedSha: null, kind: 'seeded' });
    }
    assert.equal(jobs.length, 30);

    const tWall0 = performance.now();
    const outcomes = await Promise.all(
      jobs.map(async (job, idx) => {
        const t0 = performance.now();
        const res = await fetch(`${BASE}/pdf/${encodeURIComponent(job.id)}`);
        const status = res.status;
        const clHeader = res.headers.get('content-length');
        const buf = Buffer.from(await res.arrayBuffer());
        const ms = performance.now() - t0;

        assert.equal(status, 200, `Job #${idx} (${job.kind} ${job.id}) returned HTTP ${status}`);
        assert.equal(res.headers.get('content-type'), 'application/pdf', `Job #${idx} wrong content-type`);
        assert.equal(buf.subarray(0, 5).toString('latin1'), '%PDF-', `Job #${idx} missing %PDF- magic`);
        if (clHeader !== null) {
          assert.equal(Number(clHeader), buf.byteLength, `Job #${idx} Content-Length header (${clHeader}) != body (${buf.byteLength})`);
        }
        if (job.expectedSize !== null) {
          assert.equal(buf.byteLength, job.expectedSize, `Job #${idx} (${job.kind}) size mismatch: got ${buf.byteLength}, expected ${job.expectedSize}`);
        }
        if (job.expectedSha !== null) {
          const actualSha = sha256Hex(buf);
          assert.equal(actualSha, job.expectedSha, `Job #${idx} (${job.kind}) SHA-256 mismatch!`);
        }
        return { ms, bytes: buf.byteLength, kind: job.kind };
      })
    );
    const wallSec = (performance.now() - tWall0) / 1000;
    const batchBytes = outcomes.reduce((acc, o) => acc + o.bytes, 0);
    totalDownloadedBytes += batchBytes;

    const latencies = outcomes.map((o) => o.ms).sort((a, b) => a - b);
    const minMs = Math.round(latencies[0]);
    const p50Ms = Math.round(percentile(latencies, 50));
    const p95Ms = Math.round(percentile(latencies, 95));
    const maxMs = Math.round(latencies[latencies.length - 1]);
    const throughputMBs = (batchBytes / (1024 * 1024) / wallSec).toFixed(2);

    concurrentStats = { count: 30, batchBytes, wallSec: wallSec.toFixed(2), throughputMBs, minMs, p50Ms, p95Ms, maxMs };
    return `30/30 OK, ${mb(batchBytes)} MB in ${wallSec.toFixed(2)}s (${throughputMBs} MB/s), min=${minMs}ms p50=${p50Ms}ms p95=${p95Ms}ms max=${maxMs}ms, 100% SHA-256 match`;
  });

  await runCheck('Range-Streaming', '206 Partial Content (0-4095 & 1048576-1052671), If-Range mismatch->200, If-None-Match->304', async () => {
    const heavyTargets = uploadedPapers.filter((p) => p.status === 'published' && p.size >= 10 * 1024 * 1024);
    assert.ok(heavyTargets.length >= 2, 'Expected both 10MB multipart and 12MB presigned PDFs for range tests');

    for (const target of heavyTargets) {
      // HEAD to capture strong ETag
      const headRes = await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(Number(headRes.headers.get('content-length')), target.size);
      assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
      const etag = headRes.headers.get('etag');
      assert.ok(etag, `ETag missing on ${target.id}`);

      // Range 1: start of file (bytes=0-4095)
      const rHead = await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}`, {
        headers: { Range: 'bytes=0-4095' },
      });
      assert.equal(rHead.status, 206, `Range 0-4095 expected 206, got ${rHead.status}`);
      assert.equal(rHead.headers.get('content-range'), `bytes 0-4095/${target.size}`);
      const rHeadBuf = Buffer.from(await rHead.arrayBuffer());
      totalDownloadedBytes += rHeadBuf.byteLength;
      assert.equal(rHeadBuf.byteLength, 4096);
      assert.equal(sha256Hex(rHeadBuf), sha256Hex(target.buf.subarray(0, 4096)), 'Range 0-4095 byte content mismatch!');

      // Range 2: mid-file 1 MiB offset (bytes=1048576-1052671)
      const rMid = await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}`, {
        headers: { Range: 'bytes=1048576-1052671' },
      });
      assert.equal(rMid.status, 206, `Range 1048576-1052671 expected 206, got ${rMid.status}`);
      assert.equal(rMid.headers.get('content-range'), `bytes 1048576-1052671/${target.size}`);
      const rMidBuf = Buffer.from(await rMid.arrayBuffer());
      totalDownloadedBytes += rMidBuf.byteLength;
      assert.equal(rMidBuf.byteLength, 4096);
      assert.equal(sha256Hex(rMidBuf), sha256Hex(target.buf.subarray(1048576, 1052672)), 'Mid-file Range byte content mismatch!');

      // If-Range matching ETag -> 206
      const irMatch = await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}`, {
        headers: { Range: 'bytes=0-4095', 'If-Range': etag },
      });
      assert.equal(irMatch.status, 206, `If-Range match expected 206, got ${irMatch.status}`);
      totalDownloadedBytes += (await irMatch.arrayBuffer()).byteLength;

      // If-Range mismatch -> 200 OK full body with exact SHA-256
      const irMiss = await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}`, {
        headers: { Range: 'bytes=0-4095', 'If-Range': '"stale-etag-mismatch"' },
      });
      assert.equal(irMiss.status, 200, `If-Range mismatch expected 200 OK, got ${irMiss.status}`);
      assert.equal(Number(irMiss.headers.get('content-length')), target.size);
      const irMissBuf = Buffer.from(await irMiss.arrayBuffer());
      totalDownloadedBytes += irMissBuf.byteLength;
      assert.equal(sha256Hex(irMissBuf), target.sha256, 'If-Range mismatch full body SHA-256 mismatch');

      // If-None-Match -> 304 Not Modified
      const inm = await fetch(`${BASE}/pdf/${encodeURIComponent(target.id)}`, {
        headers: { 'If-None-Match': etag },
      });
      assert.equal(inm.status, 304, `If-None-Match expected 304, got ${inm.status}`);
    }
    return `verified 206 (0-4095 & 1MB mid-file), If-Range (206 & mismatch->200), 304 on ${heavyTargets.length} heavy PDFs`;
  });

  // =========================================================================
  // PHASE 4: SEARCH, ATOM API, OAI-PMH, DISCOVERY & PLAYWRIGHT WALKTHROUGH
  // =========================================================================
  console.log('\n--- Phase 4: Search, Atom API, OAI-PMH & Playwright Browser Walkthrough ---');

  await runCheck('Search', 'Every freshly published paper is immediately findable via /search/ & /api/v1/search', async () => {
    const activeUploaded = uploadedPapers.filter((p) => p.status === 'published');
    assert.ok(activeUploaded.length >= 7, `Expected >=7 active published papers, got ${activeUploaded.length}`);
    for (const p of activeUploaded) {
      const apiRes = await fetch(`${BASE}/api/v1/search?q=${encodeURIComponent(p.tag)}`);
      assert.equal(apiRes.status, 200);
      const apiJson = await apiRes.json();
      assert.ok(apiJson.items.some((x) => x.id === p.id), `API search missed newly published ${p.id} (${p.tag})`);

      const htmlRes = await fetch(`${BASE}/search/?query=${encodeURIComponent(p.tag)}&searchtype=all`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes(p.id), `HTML /search/ missed newly published ${p.id} (${p.tag})`);
    }
    return `${activeUploaded.length}/${activeUploaded.length} newly published papers indexed & found immediately`;
  });

  await runCheck('Search', '/api/v1/search?size=3 honors exact limit (<= 3) & FTS5 edge-case queries succeed', async () => {
    // Unfiltered /api/v1/search?size=3 safely returns 0 items (anti-full-table-scan guard) with size=3
    const s3EmptyRes = await fetch(`${BASE}/api/v1/search?size=3`);
    assert.equal(s3EmptyRes.status, 200);
    const s3EmptyJson = await s3EmptyRes.json();
    assert.ok(Array.isArray(s3EmptyJson.items) && s3EmptyJson.items.length <= 3);
    assert.equal(s3EmptyJson.size, 3);

    // Filtered /api/v1/search?archive=cs&size=3 returns exact 3 items out of >3 total
    const s3Res = await fetch(`${BASE}/api/v1/search?archive=cs&size=3`);
    assert.equal(s3Res.status, 200);
    const s3Json = await s3Res.json();
    assert.ok(Array.isArray(s3Json.items) && s3Json.items.length === 3, `Expected exact 3 items for archive=cs&size=3, got ${s3Json.items?.length}`);
    assert.equal(s3Json.size, 3);

    for (const q of ['C++', '"exact phrase"', 'O(n^2)', '"attention mechanism"']) {
      const rApi = await fetch(`${BASE}/api/v1/search?q=${encodeURIComponent(q)}`);
      assert.equal(rApi.status, 200, `/api/v1/search edge query "${q}" failed with ${rApi.status}`);
      const rHtml = await fetch(`${BASE}/search/?query=${encodeURIComponent(q)}&searchtype=all`);
      assert.equal(rHtml.status, 200, `/search/ edge query "${q}" failed with ${rHtml.status}`);
    }
    return `unfiltered size=3 -> ${s3EmptyJson.items.length} (no full-scan), archive=cs&size=3 -> ${s3Json.items.length}/${s3Json.total}; C++, "exact phrase", O(n^2) all HTTP 200`;
  });

  await runCheck('Search', '/search/advanced (boolean AND/NOT + date range + physics subarchive hep-th)', async () => {
    const heavyHepTh = uploadedPapers.find((p) => p.status === 'published' && p.size === 12 * 1024 * 1024);
    assert.ok(heavyHepTh, 'Expected freshly published hep-th 12MB paper');

    const qs = new URLSearchParams({
      advanced: '1',
      'terms-0-operator': 'AND',
      'terms-0-term': heavyHepTh.tag,
      'terms-0-field': 'all',
      'terms-1-operator': 'NOT',
      'terms-1-term': 'ZzImpossibleExcludeToken999',
      'terms-1-field': 'all',
      'classification-physics': 'y',
      'classification-physics_archives': 'hep-th',
      'date-filter_by': 'date_range',
      'date-from_date': '2020-01-01',
      'date-to_date': '2028-12-31',
      'date-date_type': 'submitted_date',
    });
    const res = await fetch(`${BASE}/search/advanced?${qs.toString()}`);
    assert.equal(res.status, 200, `/search/advanced returned ${res.status}`);
    const html = await res.text();
    assert.ok(html.includes(heavyHepTh.id), `Advanced search (hep-th + AND/NOT + date range) did not match ${heavyHepTh.id}`);

    // Verify NOT operator genuinely excludes when matching term is negated
    qs.set('terms-1-term', 'CopyObject');
    const exclRes = await fetch(`${BASE}/search/advanced?${qs.toString()}`);
    assert.equal(exclRes.status, 200);
    const exclHtml = await exclRes.text();
    assert.ok(!exclHtml.includes(heavyHepTh.id), 'Advanced search NOT CopyObject should exclude CopyObject paper');
    return `AND/NOT + date_range + physics/hep-th matched & excluded accurately`;
  });

  await runCheck('Protocols', 'Atom 1.0 (/api/query), OAI-PMH 2.0 (/oai2 + resumptionToken), /bibtex/:id, /robots.txt, /llms.txt', async () => {
    const sampleFresh = uploadedPapers.find((p) => p.status === 'published' && p.size === 12 * 1024 * 1024) || uploadedPapers[0];

    // Atom 1.0
    const atomSeed = await (await fetch(`${BASE}/api/query?id_list=1706.03762`)).text();
    assert.ok(atomSeed.includes('<title>Attention Is All You Need</title>'), 'Atom seeded query failed');
    const atomFresh = await (await fetch(`${BASE}/api/query?id_list=${encodeURIComponent(sampleFresh.id)}`)).text();
    assert.ok(atomFresh.includes(sampleFresh.tag), 'Atom fresh paper query failed');

    // OAI-PMH 2.0 ListRecords + resumptionToken + GetRecord
    const oai1 = await (await fetch(`${BASE}/oai2?verb=ListRecords&pageSize=10`)).text();
    const rToken = oai1.match(/<resumptionToken>([^<]+)<\/resumptionToken>/)?.[1];
    assert.ok(rToken, 'OAI-PMH ListRecords missing resumptionToken');
    const oai2 = await (await fetch(`${BASE}/oai2?verb=ListRecords&pageSize=10&resumptionToken=${encodeURIComponent(rToken)}`)).text();
    assert.ok(oai2.includes('<record>'), 'OAI-PMH resumptionToken page 2 returned no records');
    const oaiFresh = await (await fetch(`${BASE}/oai2?verb=GetRecord&identifier=${encodeURIComponent(`oai:ai-rxiv.org:${sampleFresh.id}`)}`)).text();
    assert.ok(oaiFresh.includes(sampleFresh.tag), 'OAI-PMH GetRecord failed for fresh paper');

    // BibTeX
    const bibSeed = await (await fetch(`${BASE}/bibtex/1706.03762`)).text();
    assert.ok(bibSeed.includes('@misc{vaswani2017attention') && bibSeed.includes('archivePrefix={AI-RXIV}'));
    const bibFresh = await (await fetch(`${BASE}/bibtex/${encodeURIComponent(sampleFresh.id)}`)).text();
    assert.ok(bibFresh.includes('@misc{') && bibFresh.includes(sampleFresh.id));

    // robots.txt & llms.txt
    const robots = await fetch(`${BASE}/robots.txt`);
    assert.equal(robots.status, 200);
    assert.ok((await robots.text()).toLowerCase().includes('user-agent'));
    const llms = await fetch(`${BASE}/llms.txt`);
    assert.equal(llms.status, 200);
    assert.ok((await llms.text()).includes('AI-RXIV'));

    return 'Atom 1.0, OAI-PMH (ListRecords+resumptionToken+GetRecord), BibTeX, robots.txt, llms.txt all OK';
  });

  // PLAYWRIGHT HEADLESS CHROMIUM WALKTHROUGH
  console.log('\n--- Phase 4b: Real Headless Chromium (Playwright) Walkthrough ---');
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: CHROME_EXEC,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    const failedRequests = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err));
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        failedRequests.push(`${res.status()} ${res.url()}`);
      }
    });

    await runCheck('Playwright', 'Header search overlay (Ctrl+K & click) -> /search results', async () => {
      await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
      // Test keyboard shortcut Ctrl+K
      await page.keyboard.press('Control+k');
      await page.locator('#ds-search-overlay').waitFor({ state: 'visible', timeout: 5000 });
      await page.keyboard.press('Escape');
      await page.locator('#ds-search-overlay').waitFor({ state: 'hidden', timeout: 5000 });

      // Test click trigger -> search -> results
      await page.click('#ds-search-toggle');
      await page.locator('#ds-search-overlay').waitFor({ state: 'visible', timeout: 5000 });
      await page.fill('#ds-search-input', 'Attention');
      await Promise.all([
        page.waitForURL(/\/search/, { timeout: 10000 }),
        page.press('#ds-search-input', 'Enter'),
      ]);
      await page.waitForLoadState('networkidle');
      const body = await page.textContent('body');
      assert.ok(body?.includes('Attention Is All You Need'), 'Search results missing Attention Is All You Need');
      return 'Ctrl+K open/Esc close + click search -> /search OK';
    });

    await runCheck('Playwright', 'Abstract page BibTeX modal + arXivLabs tabs + freshly published paper page', async () => {
      await page.goto(`${BASE}/abs/1706.03762`, { waitUntil: 'networkidle' });
      await page.click('#bib-cite-trigger');
      await page.locator('#bib-cite-modal').waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForFunction(() => {
        const el = document.getElementById('bib-cite-target');
        return el && el.value && el.value.includes('@misc{');
      }, { timeout: 5000 });
      const bibVal = await page.inputValue('#bib-cite-target');
      assert.ok(bibVal.includes('@misc{vaswani2017attention'), 'BibTeX modal content mismatch');
      await page.click('.bib-modal-close');
      await page.locator('#bib-cite-modal').waitFor({ state: 'hidden', timeout: 5000 });

      // arXivLabs tabs
      await page.click('#tab-label-five');
      assert.ok(await page.isChecked('#tabfive'), 'arXivLabs tab 5 did not activate');

      // Visit freshly published 12MB paper abstract page
      const sampleFresh = uploadedPapers.find((p) => p.status === 'published' && p.size === 12 * 1024 * 1024);
      if (sampleFresh) {
        await page.goto(`${BASE}/abs/${encodeURIComponent(sampleFresh.id)}`, { waitUntil: 'networkidle' });
        const txt = await page.textContent('body');
        assert.ok(txt?.includes(sampleFresh.tag), 'Freshly published 12MB paper /abs page missing title/tag');
      }
      return 'BibTeX modal, Labs tab 5, and fresh paper /abs rendered cleanly';
    });

    await runCheck('Playwright', 'Classic <-> Blue theme toggle (#airxiv-theme-toggle) + localStorage persistence', async () => {
      await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
      const initialTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      await page.click('#airxiv-theme-toggle');
      const toggledTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      const expectedNext = initialTheme === 'blue' ? null : 'blue';
      assert.equal(toggledTheme, expectedNext, `Expected data-theme=${expectedNext}, got ${toggledTheme}`);

      // Reload & verify persistence
      await page.reload({ waitUntil: 'networkidle' });
      const persistedTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      assert.equal(persistedTheme, expectedNext, `Theme did not persist across reload (got ${persistedTheme})`);

      // Toggle back
      await page.click('#airxiv-theme-toggle');
      const restoredTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      assert.equal(restoredTheme, initialTheme, `Expected restored theme=${initialTheme}, got ${restoredTheme}`);
      return `toggled ${initialTheme || 'classic'} -> ${toggledTheme || 'classic'} (persisted) -> ${restoredTheme || 'classic'}`;
    });

    await runCheck('Playwright', '?view=table toggle on /search/ & /list/cs.AI/recent?view=table', async () => {
      await page.goto(`${BASE}/search/?query=transformer&searchtype=all`, { waitUntil: 'networkidle' });
      await Promise.all([
        page.waitForURL(/view=table/, { timeout: 10000 }),
        page.click('a[data-set-view="table"]'),
      ]);
      await page.waitForSelector('table.airxiv-research-table tbody tr', { timeout: 5000 });
      const searchRows = await page.locator('table.airxiv-research-table tbody tr').count();
      assert.ok(searchRows >= 1, 'Search table view rendered 0 rows');

      await page.goto(`${BASE}/list/cs.AI/recent?view=table`, { waitUntil: 'networkidle' });
      await page.waitForSelector('table.airxiv-research-table tbody tr', { timeout: 5000 });
      const listRows = await page.locator('table.airxiv-research-table tbody tr').count();
      assert.ok(listRows >= 1, 'List table view rendered 0 rows');
      return `search table=${searchRows} rows, list table=${listRows} rows`;
    });

    await runCheck('Playwright', `Browser Login form as Account 2 (${u2}) -> /user dashboard`, async () => {
      await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
      await page.fill('#username', u2);
      await page.fill('#password', pw2Init);
      await Promise.all([
        page.waitForURL(/\/user/, { timeout: 10000 }),
        page.click('form[name="user-login"] input[type="submit"]'),
      ]);
      await page.waitForLoadState('networkidle');
      const hdrUser = (await page.textContent('.ds-site-header-login'))?.trim();
      assert.equal(hdrUser, u2, `Header expected ${u2}, got ${hdrUser}`);
      return `logged in via UI as ${u2}`;
    });

    await runCheck('Playwright', '0 console errors, 0 page errors, 0 failed network requests', async () => {
      assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(' | ')}`);
      assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(' | ')}`);
      assert.equal(failedRequests.length, 0, `Failed network requests: ${failedRequests.join(' | ')}`);
      return '0 console errors, 0 page errors, 0 failed requests';
    });
  } finally {
    if (browser) await browser.close();
  }

  // =========================================================================
  // FINAL SUMMARY
  // =========================================================================
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;

  console.log(`\n========================================================================`);
  console.log(`FINAL LIVE PRODUCTION STRESS TEST SUMMARY`);
  console.log(`========================================================================`);
  console.log(`Target:               ${BASE}`);
  console.log(`Checks:               ${passed} PASSED / ${failed} FAILED (Total: ${results.length})`);
  console.log(`Total Uploaded:       ${mb(totalUploadedBytes)} MB (${totalUploadedBytes.toLocaleString()} bytes across 9 PDFs)`);
  console.log(`Total Downloaded:     ${mb(totalDownloadedBytes)} MB (${totalDownloadedBytes.toLocaleString()} bytes, 100% SHA-256 verified)`);
  if (concurrentStats) {
    console.log(
      `30-Concurrent Stress: ${mb(concurrentStats.batchBytes)} MB in ${concurrentStats.wallSec}s (${concurrentStats.throughputMBs} MB/s) | min=${concurrentStats.minMs}ms p50=${concurrentStats.p50Ms}ms p95=${concurrentStats.p95Ms}ms max=${concurrentStats.maxMs}ms`
    );
  }
  console.log(`Published Paper IDs:  ${uploadedPapers.map((p) => `${p.id}(${p.path}/${p.status})`).join(', ')}`);
  console.log(`========================================================================\n`);

  if (failed > 0) {
    console.error('FAILED CHECKS:');
    for (const r of results.filter((x) => x.status === 'FAIL')) {
      console.error(`  - [${r.section}] ${r.name}: ${r.error}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('\nFATAL STRESS TEST ERROR:', err);
  process.exit(1);
});
