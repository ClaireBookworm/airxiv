import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';

const BASE = process.env.LOCAL_BASE || 'http://127.0.0.1:8787';
const INGEST_KEY = process.env.INGEST_API_KEY || '';
const IS_PROD_TARGET = process.env.E2E_PROD === 'true' || BASE.startsWith('https://');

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
}

async function req(jar, path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  const cookie = jar.header();
  if (cookie) headers.set('Cookie', cookie);
  const res = await fetch(BASE + path, { redirect: 'manual', ...opts, headers });
  jar.update(res);
  return res;
}

function makeLargeValidPdf(sizeBytes) {
  const hdr = '%PDF-1.4\n';
  const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
  const o3 = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n';
  const off1 = hdr.length;
  const off2 = off1 + o1.length;
  const off3 = off2 + o2.length;
  const prefix = hdr + o1 + o2 + o3 + '% ';
  const padWidth = (n) => String(n).padStart(10, '0');
  const buildTrailer = (xrefOff) =>
    `\nxref\n0 4\n0000000000 65535 f \n${padWidth(off1)} 00000 n \n${padWidth(off2)} 00000 n \n${padWidth(off3)} 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
  // Compute exact trailer length so xrefOff matches byte position of 'xref'
  const dummy = buildTrailer(sizeBytes);
  const padLen = Math.max(4, sizeBytes - prefix.length - dummy.length);
  let xrefOff = prefix.length + padLen + 1; // +1 for leading '\n' before 'xref'
  let trailer = buildTrailer(xrefOff);
  // Adjust padLen if xrefOff digit count changed trailer length
  const exactPadLen = Math.max(4, sizeBytes - prefix.length - trailer.length);
  xrefOff = prefix.length + exactPadLen + 1;
  trailer = buildTrailer(xrefOff);
  const totalLen = prefix.length + exactPadLen + trailer.length;
  const buf = Buffer.alloc(totalLen, 0x41);
  buf.write(prefix, 0, 'latin1');
  buf.write(trailer, prefix.length + exactPadLen, 'latin1');
  return buf;
}

/** Construct a valid PDF 1.5 with FlateDecode XRef stream & nested /DecodeParms << /Columns 5 /Predictor 12 >> (pdflatex style). */
function makePdf15XrefStreamWithNestedDecodeParms() {
  const hdr = '%PDF-1.5\n';
  const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
  const o3 = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n';
  const off1 = hdr.length;
  const off2 = off1 + o1.length;
  const off3 = off2 + o2.length;
  const xrefOff = off3 + o3.length;

  // W = [1 3 1] -> rowWidth = 5 bytes; /Predictor 12 (PNG Up filter = 2) -> each row prefixed by 0x02
  const rawRows = [
    [0, 0, 0, 0, 255],
    [1, (off1 >> 16) & 0xff, (off1 >> 8) & 0xff, off1 & 0xff, 0],
    [1, (off2 >> 16) & 0xff, (off2 >> 8) & 0xff, off2 & 0xff, 0],
    [1, (off3 >> 16) & 0xff, (off3 >> 8) & 0xff, off3 & 0xff, 0],
    [1, (xrefOff >> 16) & 0xff, (xrefOff >> 8) & 0xff, xrefOff & 0xff, 0],
  ];
  const filtered = Buffer.alloc(rawRows.length * 6);
  let prev = [0, 0, 0, 0, 0];
  for (let r = 0; r < rawRows.length; r++) {
    filtered[r * 6] = 2; // PNG Up
    for (let c = 0; c < 5; c++) {
      filtered[r * 6 + 1 + c] = (rawRows[r][c] - prev[c]) & 0xff;
    }
    prev = rawRows[r];
  }
  const compressed = deflateSync(filtered);
  // Put /DecodeParms << ... >> BEFORE /W, /Size, /Root to specifically verify balanced << >> parsing!
  const xrefDict =
    `4 0 obj\n<< /Type /XRef /Filter /FlateDecode /DecodeParms << /Columns 5 /Predictor 12 >> ` +
    `/Size 5 /W [1 3 1] /Root 1 0 R /Length ${compressed.length} >>\nstream\n`;
  const xrefEnd = `\nendstream\nendobj\nstartxref\n${xrefOff}\n%%EOF\n`;
  return Buffer.concat([
    Buffer.from(hdr + o1 + o2 + o3 + xrefDict, 'latin1'),
    compressed,
    Buffer.from(xrefEnd, 'latin1'),
  ]);
}

function extractCsrf(html) {
  return html.match(/name="csrf_token" value="([^"]+)"/)?.[1] || '';
}

async function run() {
  console.log(`Running AI-RXIV E2E verification against ${BASE} (prod=${IS_PROD_TARGET})`);
  const jar = new CookieJar();

  // 1. Health & seed verification (no user count leak)
  let res = await req(jar, '/api/v1/health');
  assert.equal(res.status, 200, 'health should return 200');
  const health = await res.json();
  assert.equal(health.ok, true);
  assert.equal(health.service, 'ai-rxiv');
  assert.ok(health.counts.papers >= 25, `expected >= 25 seeded papers, got ${health.counts.papers}`);
  assert.equal(health.counts.users, undefined, 'health must NOT leak user count');
  console.log(`  [PASS] Health & seed: ${health.counts.papers} papers (0 user-count leak)`);

  // 2. All core pages render cleanly with HTTP 200 + AI-RXIV branding
  const routes = [
    '/',
    '/demo',
    '/abs/1706.03762',
    '/abs/1706.03762v1',
    '/list/cs.AI/recent',
    '/list/cs.AI/new',
    '/list/cs/recent',
    '/list/cs/1706',
    '/list/grp_cs/recent',
    '/list/grp_cs/1706',
    '/list/physics/recent',
    '/archive/cs',
    '/catchup',
    '/search/?query=transformer&searchtype=all',
    '/search/advanced?advanced=1&terms-0-term=Attention&terms-0-field=title',
    '/login',
    '/user/register',
    '/user/lost_password',
    '/about',
    '/help',
    '/help/api',
    '/status',
  ];
  for (const r of routes) {
    const rr = await req(jar, r);
    assert.equal(rr.status, 200, `Route ${r} returned ${rr.status}`);
    if (r === '/') {
      const html = await rr.text();
      assert.ok(html.includes('AI-RXIV'), 'Homepage must display AI-RXIV branding');
      assert.ok(html.includes('ai-rxiv-theme.css'), 'Homepage must load ai-rxiv-theme.css');
      assert.ok(html.includes('ai-rxiv-logo.svg'), 'Homepage must load ai-rxiv-logo.svg');
      assert.ok(!html.includes('simons-foundation'), 'No third-party funder PNGs');
    }
  }
  const fmtRedir = await req(jar, '/format/1706.03762');
  assert.equal(fmtRedir.status, 301, `/format redirect returned ${fmtRedir.status}`);
  console.log(`  [PASS] All ${routes.length} core AI-RXIV pages returned HTTP 200 with blue branding (+ /format 301)`);

  // 3. Bad query params & malformed IDs never return 500
  const badParamRes = await req(jar, '/list/cs.AI/recent?skip=abc&show=xyz');
  assert.equal(badParamRes.status, 200, 'Malformed int query params must safely fallback');
  const badDecodeRes = await req(jar, '/abs/%25E0%E0');
  assert.equal(badDecodeRes.status, 404, 'Malformed percent-encoding must return 404, not 500');
  const badVersionRes = await req(jar, '/pdf/1706.03762v999');
  assert.equal(badVersionRes.status, 404, 'Nonexistent version v999 must return 404');
  console.log('  [PASS] Bad query params, malformed IDs, and /pdf/...v999 -> 404');

  // 4. FTS5 special characters (C++, quoted phrases, O(n^2)) never crash
  for (const q of ['C++', '"attention mechanism"', 'O(n^2) OR NOT']) {
    const sr = await req(jar, `/api/v1/search?q=${encodeURIComponent(q)}`);
    assert.equal(sr.status, 200, `FTS5 special query "${q}" failed with ${sr.status}`);
  }
  console.log('  [PASS] FTS5 special-character search hygiene (C++, phrases, operators)');

  // 5. Read-only PDF streaming + HTTP 206 Range + RFC 9110 If-Range + 304 ETag
  res = await req(jar, '/pdf/1706.03762');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  const etag = res.headers.get('etag');
  assert.ok(etag, 'ETag should be set');
  const pdfBuf = Buffer.from(await res.arrayBuffer());
  assert.equal(pdfBuf.subarray(0, 5).toString('latin1'), '%PDF-', 'Valid PDF magic header');

  // HTTP 206 Partial Content
  const rangeRes = await req(jar, '/pdf/1706.03762', { headers: { Range: 'bytes=0-127' } });
  assert.equal(rangeRes.status, 206, 'Range request must return 206');
  assert.ok(rangeRes.headers.get('content-range')?.startsWith('bytes 0-127/'));
  const partialBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(partialBuf.length, 128);
  assert.equal(partialBuf.subarray(0, 5).toString('latin1'), '%PDF-');

  // RFC 9110 If-Range matching ETag -> 206
  const ifRangeMatch = await req(jar, '/pdf/1706.03762', {
    headers: { Range: 'bytes=0-63', 'If-Range': etag },
  });
  assert.equal(ifRangeMatch.status, 206, 'If-Range matching strong ETag must return 206');

  // RFC 9110 If-Range mismatched ETag -> full 200 OK
  const ifRangeMismatch = await req(jar, '/pdf/1706.03762', {
    headers: { Range: 'bytes=0-63', 'If-Range': '"stale-etag-mismatch"' },
  });
  assert.equal(ifRangeMismatch.status, 200, 'If-Range mismatch must return full 200 OK per RFC 9110');
  const fullBuf = Buffer.from(await ifRangeMismatch.arrayBuffer());
  assert.equal(fullBuf.length, pdfBuf.length, 'If-Range mismatch must return full body');

  // Conditional 304 Not Modified
  const notMod = await req(jar, '/pdf/1706.03762', { headers: { 'If-None-Match': etag } });
  assert.equal(notMod.status, 304, 'If-None-Match must return 304');
  console.log(`  [PASS] R2 PDF streaming (${pdfBuf.length} B), 206 Range, If-Range (206 & 200), 304 ETag`);

  // 6. BibTeX, Atom 1.0 API, and OAI-PMH 2.0 (ListRecords + resumptionToken + ListIdentifiers)
  const bib = await (await req(jar, '/bibtex/1706.03762')).text();
  assert.ok(bib.includes('@misc{vaswani2017attention'), 'BibTeX key mismatch');
  assert.ok(bib.includes('archivePrefix={AI-RXIV}'), 'BibTeX archivePrefix must be AI-RXIV');

  const atom = await (await req(jar, '/api/query?id_list=1706.03762')).text();
  assert.ok(atom.includes('<title>Attention Is All You Need</title>'), 'Atom feed mismatch');

  const oaiGet = await (await req(jar, '/oai2?verb=GetRecord&identifier=oai:ai-rxiv.com:1706.03762&metadataPrefix=oai_dc')).text();
  assert.ok(oaiGet.includes('<dc:title>Attention Is All You Need</dc:title>'), 'OAI-PMH GetRecord mismatch');

  const oaiBad = await (await req(jar, '/oai2?verb=ListRecords')).text();
  assert.ok(oaiBad.includes('code="badArgument"'), 'OAI-PMH missing metadataPrefix must return badArgument');

  const oaiPage1 = await (await req(jar, '/oai2?verb=ListRecords&metadataPrefix=oai_dc&pageSize=10')).text();
  const rToken = oaiPage1.match(/<resumptionToken>([^<]+)<\/resumptionToken>/)?.[1];
  assert.ok(rToken, 'OAI-PMH ListRecords must emit resumptionToken when > pageSize');
  const oaiPage2 = await (await req(jar, `/oai2?verb=ListRecords&pageSize=10&resumptionToken=${encodeURIComponent(rToken)}`)).text();
  assert.ok(oaiPage2.includes('<record>'), 'OAI-PMH resumptionToken page 2 must return records');

  const oaiIds = await (await req(jar, '/oai2?verb=ListIdentifiers&metadataPrefix=oai_dc&pageSize=5')).text();
  assert.ok(oaiIds.includes('<ListIdentifiers>') && oaiIds.includes('<header>'), 'OAI-PMH ListIdentifiers must work');
  console.log('  [PASS] BibTeX, Atom 1.0 (/api/query), and OAI-PMH 2.0 (GetRecord, resumptionToken, ListIdentifiers)');

  // 7. Auth flow: Register -> Email Verify (dev) -> Password Change -> Revoke Sessions -> Password Reset -> Logout
  const regPage = await (await req(jar, '/user/register')).text();
  const regCsrf = extractCsrf(regPage);
  assert.ok(regCsrf, 'Registration CSRF token missing');

  const uniq = `t_${Date.now().toString(36).slice(-7)}`;
  const initialPw = 'StrongPassword123!';
  const changedPw = 'RotatedPassword456!';
  const finalPw = 'ResetPassword789!';

  const regRes = await req(jar, '/user/register', {
    method: 'POST',
    body: new URLSearchParams({
      csrf_token: regCsrf,
      email: `${uniq}@example.edu`,
      username: uniq,
      password: initialPw,
      _password: initialPw,
      first_name: 'Alan',
      last_name: 'Turing',
      affiliation: 'Open Science Lab',
      career_status: 'Professor',
      default_category: 'cs.AI',
      orcid: '0000-0001-2345-6789',
    }),
  });
  assert.equal(regRes.status, 302, `Register expected 302, got ${regRes.status}`);
  const devVerifyLink = regRes.headers.get('x-dev-verify-link');

  // Verify new account defaults to Unverified and non-endorser
  const dashHtml1 = await (await req(jar, '/user')).text();
  assert.ok(dashHtml1.includes(uniq), 'Dashboard should show logged-in username');
  assert.ok(dashHtml1.includes('Unverified'), 'New account must default to email_verified=0');
  assert.ok(dashHtml1.includes('Standard submitter'), 'New account must default to is_endorser=0');

  // Verify email in dev mode using the read-only GET confirm + CSRF-protected POST flow
  if (devVerifyLink) {
    // Unauthenticated GET must redirect to /login WITHOUT consuming the token!
    const unauthJar = new CookieJar();
    const unauthGet = await req(unauthJar, devVerifyLink);
    assert.equal(unauthGet.status, 302, 'Unauthenticated GET /user/verify_email must redirect to /login');
    assert.ok(unauthGet.headers.get('location')?.startsWith('/login'));

    // Authenticated GET renders confirmation form (read-only)
    const vGet = await req(jar, devVerifyLink);
    assert.equal(vGet.status, 200, 'Authenticated GET /user/verify_email must render confirmation form');
    const vHtml = await vGet.text();
    const vCsrf = extractCsrf(vHtml);
    assert.ok(vCsrf, 'Verification confirmation form must include CSRF token');
    const vToken = decodeURIComponent(devVerifyLink.split('token=')[1]);

    // Authenticated POST with CSRF confirms email verification
    const vPost = await req(jar, '/user/verify_email', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: vCsrf, token: vToken }),
    });
    assert.equal(vPost.status, 302, 'Valid POST /user/verify_email must redirect');
    const dashVerified = await (await req(jar, '/user')).text();
    assert.ok(dashVerified.includes('Verified'), 'User should be marked Verified after POST confirmation');

    // Reusing single-use token must fail 400 on both GET and POST
    const replayGet = await req(jar, devVerifyLink);
    assert.equal(replayGet.status, 400, 'Replaying verification token on GET must return 400');
    const replayPost = await req(jar, '/user/verify_email', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: vCsrf, token: vToken }),
    });
    assert.equal(replayPost.status, 400, 'Replaying verification token on POST must return 400');
  }

  // Open a second session (jar2) to test revoke-others & password-change session invalidation
  const jar2 = new CookieJar();
  const loginPage2 = await (await req(jar2, '/login')).text();
  const loginCsrf2 = extractCsrf(loginPage2);
  const login2Res = await req(jar2, '/login', {
    method: 'POST',
    body: new URLSearchParams({ csrf_token: loginCsrf2, username: uniq, password: initialPw, next_page: '/user' }),
  });
  assert.equal(login2Res.status, 302);
  assert.equal((await req(jar2, '/user')).status, 200, 'Second session should be active');

  // Revoke all other sessions from jar1 -> jar2 MUST immediately lose access (strong consistency!)
  const userCsrf = extractCsrf(dashHtml1);
  assert.ok(userCsrf, 'Dashboard CSRF token missing');
  const revokeRes = await req(jar, '/user/sessions/revoke-others', {
    method: 'POST',
    body: new URLSearchParams({ csrf_token: userCsrf }),
  });
  assert.equal(revokeRes.status, 302);
  const jar2AfterRevoke = await req(jar2, '/user');
  assert.equal(jar2AfterRevoke.status, 302, 'Revoked session must immediately fail auth');
  assert.ok(jar2AfterRevoke.headers.get('location')?.startsWith('/login'));

  // Change password (verifies current password)
  const badPwChange = await req(jar, '/user/password', {
    method: 'POST',
    body: new URLSearchParams({
      csrf_token: userCsrf,
      current_password: 'wrong-password',
      new_password: changedPw,
      confirm_password: changedPw,
    }),
  });
  assert.equal(badPwChange.status, 401, 'Wrong current password must return 401');

  const goodPwChange = await req(jar, '/user/password', {
    method: 'POST',
    body: new URLSearchParams({
      csrf_token: userCsrf,
      current_password: initialPw,
      new_password: changedPw,
      confirm_password: changedPw,
    }),
  });
  assert.equal(goodPwChange.status, 302, 'Password change must succeed');

  // Password reset flow (in dev mode we can exercise the full single-use reset link)
  if (!IS_PROD_TARGET) {
    const lostPage = await (await req(jar, '/user/lost_password')).text();
    const lostCsrf = extractCsrf(lostPage);
    const lostRes = await req(jar, '/user/lost_password', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: lostCsrf, email: `${uniq}@example.edu` }),
    });
    assert.equal(lostRes.status, 200);
    const lostHtml = await lostRes.text();
    const resetLink = lostHtml.match(/href="(\/user\/reset_password\?token=[^"]+)"/)?.[1];
    assert.ok(resetLink, 'Dev mode must show password reset link');
    const resetPage = await (await req(jar, resetLink)).text();
    const resetCsrf = extractCsrf(resetPage);
    const tokenVal = decodeURIComponent(resetLink.split('token=')[1]);
    const resetPost = await req(jar, '/user/reset_password', {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: resetCsrf,
        token: tokenVal,
        password: finalPw,
        _password: finalPw,
      }),
    });
    assert.equal(resetPost.status, 302, 'Password reset must succeed and redirect');
    // Resetting password must have revoked jar1 immediately!
    const jar1AfterReset = await req(jar, '/user');
    assert.equal(jar1AfterReset.status, 302, 'Password reset must revoke all existing sessions');

    // Re-login with finalPw
    const lp = await (await req(jar, '/login')).text();
    const lc = extractCsrf(lp);
    const reLogin = await req(jar, '/login', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: lc, username: uniq, password: finalPw, next_page: '/user' }),
    });
    assert.equal(reLogin.status, 302);
  } else {
    // Test CSRF-safe POST logout + re-login on prod
    const logoutGet = await req(jar, '/logout');
    assert.equal(logoutGet.status, 302);
    assert.equal((await req(jar, '/user')).status, 200, 'GET /logout must NOT log out (CSRF-safe)');
    const logoutPost = await req(jar, '/logout', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: userCsrf }),
    });
    assert.equal(logoutPost.status, 302);
    assert.equal((await req(jar, '/user')).status, 302, 'POST /logout must immediately revoke session');
    const lp = await (await req(jar, '/login')).text();
    const lc = extractCsrf(lp);
    const reLogin = await req(jar, '/login', {
      method: 'POST',
      body: new URLSearchParams({ csrf_token: lc, username: uniq, password: changedPw, next_page: '/user' }),
    });
    assert.equal(reLogin.status, 302);
  }
  console.log(`  [PASS] Full Auth & Strong-Consistency Security (Register, Verify, Change PW, Reset PW, Revoke Sessions as ${uniq})`);

  // Refresh session CSRF token after re-login
  const dashNow = await (await req(jar, '/user')).text();
  const sessionCsrf = extractCsrf(dashNow);
  assert.ok(sessionCsrf);

  // 8. Security guard: non-admin user MUST get 403 on /api/v1/ingest/batch
  const unauthBatch = await req(jar, '/api/v1/ingest/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': sessionCsrf },
    body: JSON.stringify({
      papers: [
        {
          id: '1706.03762',
          title: 'Hijack Attempt',
          abstract: 'Must be blocked.',
          authors: [{ name: 'Attacker' }],
          primaryCategory: 'cs.AI',
        },
      ],
    }),
  });
  assert.equal(unauthBatch.status, 403, 'Non-admin user MUST receive 403 on /api/v1/ingest/batch');
  console.log('  [PASS] Admin/Service-Token guard: non-admin receives 403 on /api/v1/ingest/batch');

  // 9. GET /submit is strictly read-only, POST /submit/new creates draft, 6.5 MB Multipart R2 Upload + Publish
  const getSubmit = await req(jar, '/submit');
  assert.equal(getSubmit.status, 200, 'GET /submit with no draft must render read-only start page (no DB write on GET)');

  const newSub = await req(jar, '/submit/new', {
    method: 'POST',
    body: new URLSearchParams({ csrf_token: sessionCsrf }),
  });
  assert.equal(newSub.status, 302);
  const subPath = newSub.headers.get('location');
  assert.ok(subPath?.startsWith('/submit/sub_'));
  const subId = subPath.split('/').pop();

  // Attempting to publish without a PDF must fail 400 in production
  if (IS_PROD_TARGET) {
    const noPdfPub = await req(jar, `/submit/${subId}/publish`, {
      method: 'POST',
      body: new URLSearchParams({
        csrf_token: sessionCsrf,
        action: 'publish',
        primary_category: 'cs.AI',
        title: 'Should Fail Without PDF',
        authors: 'Alan Turing',
        abstract: 'No PDF attached.',
        policy_accepted: '1',
      }),
    });
    assert.equal(noPdfPub.status, 400, 'Publish without PDF must be rejected 400 in production');
  }

  // Corrupt/pageless PDF (%PDF- header + %%EOF only, no Catalog/Pages) MUST be rejected 400!
  const bogusPdfRes = await req(jar, `/api/v1/uploads/direct?submissionId=${encodeURIComponent(subId)}&filename=bogus.pdf`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf', 'X-CSRF-Token': sessionCsrf },
    body: Buffer.from('%PDF-1.4\nThis is not a real PDF with pages\n%%EOF\n', 'latin1'),
  });
  assert.equal(bogusPdfRes.status, 400, 'Bogus pageless PDF must be rejected 400');

  // PDF 1.5+ with FlateDecode XRef stream + nested /DecodeParms << /Columns 5 /Predictor 12 >> MUST pass 200!
  const pdf15Buf = makePdf15XrefStreamWithNestedDecodeParms();
  const pdf15Res = await req(jar, `/api/v1/uploads/direct?submissionId=${encodeURIComponent(subId)}&filename=pdflatex15.pdf`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf', 'X-CSRF-Token': sessionCsrf },
    body: pdf15Buf,
  });
  assert.equal(pdf15Res.status, 200, `PDF 1.5 nested /DecodeParms XRef stream must pass 200, got ${pdf15Res.status}`);

  const bigPdf = makeLargeValidPdf(6_500_000);
  const bigPdfSize = bigPdf.byteLength;
  const part1 = bigPdf.subarray(0, 5_242_880);
  const part2 = bigPdf.subarray(5_242_880);

  const initRes = await req(jar, '/api/v1/uploads/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': sessionCsrf },
    body: JSON.stringify({
      submissionId: subId,
      filename: 'massive-paper.pdf',
      contentType: 'application/pdf',
      expectedSize: bigPdfSize,
    }),
  });
  assert.equal(initRes.status, 200, `Multipart init failed: ${initRes.status}`);
  const initJson = await initRes.json();

  const p1Res = await (
    await req(jar, `/api/v1/uploads/${encodeURIComponent(initJson.uploadId)}/part?partNumber=1`, {
      method: 'PUT',
      headers: { 'X-CSRF-Token': sessionCsrf },
      body: part1,
    })
  ).json();
  const p2Res = await (
    await req(jar, `/api/v1/uploads/${encodeURIComponent(initJson.uploadId)}/part?partNumber=2`, {
      method: 'PUT',
      headers: { 'X-CSRF-Token': sessionCsrf },
      body: part2,
    })
  ).json();
  assert.ok(p1Res.ok && p2Res.ok, 'Both multipart chunks must succeed');

  const compRes = await req(jar, `/api/v1/uploads/${encodeURIComponent(initJson.uploadId)}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': sessionCsrf },
    body: JSON.stringify({
      parts: [
        { partNumber: 1, etag: p1Res.etag },
        { partNumber: 2, etag: p2Res.etag },
      ],
    }),
  });
  assert.equal(compRes.status, 200);
  const compJson = await compRes.json();
  assert.equal(compJson.sizeBytes, bigPdfSize);

  // Publish submission (using exact draftRev returned by upload completion!)
  const pubRes = await req(jar, `/submit/${subId}/publish`, {
    method: 'POST',
    body: new URLSearchParams({
      csrf_token: sessionCsrf,
      draft_rev: String(compJson.draftRev),
      action: 'publish',
      primary_category: 'cs.AI',
      cross_categories: 'cs.DC',
      title: `Cloudflare R2 Massive PDF Benchmark ${uniq}`,
      authors: 'Alan Turing, Ada Lovelace',
      ai_models: `Model-${uniq}, gpt-6.2-sol, GPT-6.2-SOL`,
      abstract: 'Empirical evaluation of zero-egress sharded R2 multipart PDF streaming and D1 FTS5 indexing.',
      comments: '6.5 MB test PDF',
      license_uri: 'https://ai-rxiv.com/licenses/nonexclusive-distrib/1.0/',
      policy_accepted: '1',
    }),
  });
  assert.equal(pubRes.status, 302);
  const absUrl = pubRes.headers.get('location');
  assert.ok(absUrl?.startsWith('/abs/'));
  const newPaperId = absUrl.replace('/abs/', '');

  // Verify published paper is searchable via FTS5 & streams exact 6.5 MB PDF from R2
  const searchJson = await (await req(jar, `/api/v1/search?q=${encodeURIComponent(uniq)}`)).json();
  assert.ok(searchJson.items.some((x) => x.id === newPaperId), 'Published paper must appear in FTS5 search');

  const model = `Model-${uniq}`;
  const first = searchJson.items.find((p) => p.id === newPaperId);
  assert.deepEqual(first.ai_models, [model, 'gpt-6.2-sol']);
  assert.deepEqual(first.authors.map((a) => a.name), ['Alan Turing', 'Ada Lovelace']);
  const modelSearch = async (field) => (await req(jar, `/api/v1/search?field=${field}&q=${encodeURIComponent(model)}&order=`)).json();
  assert.ok((await modelSearch('model')).items.some((p) => p.id === newPaperId));
  assert.ok((await modelSearch('all')).items.some((p) => p.id === newPaperId));
  assert.ok(!(await modelSearch('author')).items.some((p) => p.id === newPaperId));
  const abs = await (await req(jar, absUrl)).text();
  const modelLink = 'searchtype=model&amp;query=' + encodeURIComponent(model);
  const metadata = abs.split('<div class="metatable">')[1]?.split('</table>')[0];
  assert.ok(metadata?.includes('AI models:') && metadata.includes(modelLink));
  const displayLink = 'searchtype=model&amp;query=gpt-6.2-sol">GPT-6.2 Sol</a>';
  assert.ok(metadata.includes(displayLink));
  function checkByline(html, className) {
    const byline = html.split(`<div class="${className}">`)[1]?.split('</div>')[0];
    assert.ok(byline?.includes(modelLink));
    assert.ok(byline.indexOf(modelLink) < byline.indexOf('searchtype=author'));
    assert.ok(byline.includes(displayLink) && !byline.includes('(AI model'));
    assert.ok(!byline.split('<span class="authors">')[1].includes(modelLink));
  }
  checkByline(abs, 'paper-credits');
  assert.deepEqual([...abs.matchAll(/name="citation_author" content="([^"]+)"/g)].map((m) => m[1]),
    ['Alan Turing', 'Ada Lovelace']);
  const results = await (await req(jar, `/search/?searchtype=model&query=${encodeURIComponent(model)}`)).text();
  assert.ok(results.includes('value="model">AI model</option>'));
  checkByline(results, 'xr-auth');
  const streamedHead = await req(jar, `/pdf/${newPaperId}`, { method: 'HEAD' });
  assert.equal(streamedHead.status, 200);
  assert.equal(Number(streamedHead.headers.get('content-length')), bigPdfSize);
  console.log(`  [PASS] 6.5 MB Multipart R2 Upload -> Published AI-RXIV:${newPaperId} -> FTS5 indexed & R2 Range-streamable!`);

  // 10. Paper Replacement (v2) + Paper Withdrawal (v3)
  const replInit = await req(jar, `/submit/replace/${encodeURIComponent(newPaperId)}`, {
    method: 'POST',
    body: new URLSearchParams({ csrf_token: sessionCsrf }),
  });
  assert.equal(replInit.status, 302, 'Replace init must redirect to replacement draft');
  const replSubId = replInit.headers.get('location').split('/').pop();

  const replacementForm = await (await req(jar, `/submit/${replSubId}`)).text();
  assert.ok(replacementForm.includes(`value="${model}, gpt-6.2-sol"`));
  const replPub = await req(jar, `/submit/${replSubId}/publish`, {
    method: 'POST',
    body: new URLSearchParams({
      csrf_token: sessionCsrf,
      draft_rev: '1',
      action: 'publish',
      primary_category: 'cs.AI',
      title: `Cloudflare R2 Massive PDF Benchmark ${uniq} (Revised v2)`,
      authors: 'Alan Turing, Ada Lovelace',
      ai_models: '',
      abstract: 'Updated v2 abstract confirming immutable version history.',
      comments: 'Revised v2',
      license_uri: 'https://ai-rxiv.com/licenses/nonexclusive-distrib/1.0/',
      policy_accepted: '1',
    }),
  });
  assert.equal(replPub.status, 302);
  const v2Meta = await (await req(jar, `/api/v1/papers/${encodeURIComponent(newPaperId)}`)).json();
  assert.equal(v2Meta.latestVersion, 2, 'Paper must advance to v2 on replacement');

  assert.deepEqual(v2Meta.ai_models, []);
  assert.ok(!(await modelSearch('model')).items.some((p) => p.id === newPaperId));
  const v1Meta = await (await req(jar, `/api/v1/papers/${newPaperId}v1`)).json();
  assert.deepEqual(v1Meta.ai_models, [model, 'gpt-6.2-sol']);
  const v1Feed = await (await req(jar, `/api/query?id_list=${newPaperId}v1`)).text();
  assert.ok(v1Feed.includes('>' + model + '</airxiv:ai_model>'));
  const cleared = await (await req(jar, absUrl)).text();
  assert.ok(!cleared.includes('class="ai-models"') && !cleared.includes('class="model-credit"'));

  // Withdraw paper
  const withdrawRes = await req(jar, `/user/withdraw/${encodeURIComponent(newPaperId)}`, {
    method: 'POST',
    body: new URLSearchParams({ csrf_token: sessionCsrf, reason: 'E2E automated withdrawal test.' }),
  });
  assert.equal(withdrawRes.status, 302);
  const withdrawnAbs = await (await req(jar, `/abs/${encodeURIComponent(newPaperId)}`)).text();
  assert.ok(withdrawnAbs.includes('Withdrawn Article:'), 'Abstract page must render withdrawal notice');
  const withdrawnPdf = await req(jar, `/pdf/${encodeURIComponent(newPaperId)}`);
  assert.equal(withdrawnPdf.status, 404, 'Withdrawn latest PDF must return 404');
  console.log(`  [PASS] Paper Replacement (v2) & Withdrawal (v3 + notice + 404 latest PDF)`);

  // 10b. First-Class Agent API: Mint Personal Bearer API Key -> Auto-Draft Direct Upload -> POST /api/v1/papers -> Revoke Key
  const robotsRes = await req(jar, '/robots.txt');
  assert.equal(robotsRes.status, 200, '/robots.txt must return 200');
  const llmsRes = await req(jar, '/llms.txt');
  assert.equal(llmsRes.status, 200, '/llms.txt must return 200');

  const keyCreateRes = await req(jar, '/user/api-keys', {
    method: 'POST',
    body: new URLSearchParams({ csrf_token: sessionCsrf, key_name: 'E2E Autonomous Agent' }),
  });
  assert.equal(keyCreateRes.status, 200);
  const keyHtml = await keyCreateRes.text();
  const rawApiKey = keyHtml.match(/(airxiv_[0-9a-f]{48})/)?.[1];
  assert.ok(rawApiKey, 'Personal API key airxiv_... must be displayed once on creation');

  const agentPdf = makeLargeValidPdf(4096);
  const agentUpRes = await fetch(`${BASE}/api/v1/uploads/direct?filename=agent-paper.pdf`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${rawApiKey}`, 'Content-Type': 'application/pdf' },
    body: agentPdf,
  });
  assert.equal(agentUpRes.status, 200, `Agent direct upload failed: ${agentUpRes.status}`);
  const agentUpJson = await agentUpRes.json();
  assert.ok(agentUpJson.submissionId?.startsWith('sub_'), 'Agent upload must auto-create submissionId');

  const agentPubRes = await fetch(`${BASE}/api/v1/papers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rawApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      submissionId: agentUpJson.submissionId,
      primaryCategory: 'cs.AI',
      crossCategories: ['cs.LG'],
      title: `Autonomous Agent API Paper ${uniq}`,
      authors: [{ name: 'Agent Researcher' }],
      ai_models: ['Example model'],
      abstract: 'Published end-to-end via Personal Bearer API Key and POST /api/v1/papers.',
      policyAccepted: true,
    }),
  });
  assert.equal(agentPubRes.status, 201, `Agent POST /api/v1/papers expected 201, got ${agentPubRes.status}`);
  const agentPubJson = await agentPubRes.json();
  assert.deepEqual((await (await req(jar, `/api/v1/papers/${agentPubJson.id}`)).json()).ai_models, ['Example model']);
  assert.ok(agentPubJson.ok && agentPubJson.id && agentPubJson.pdfUrl);

  // Test DELETE /api/v1/submissions/:id on an abandoned draft with an attached PDF (clean R2 reclaim)
  const tempDraftUp = await fetch(`${BASE}/api/v1/uploads/direct?filename=discard.pdf`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${rawApiKey}`, 'Content-Type': 'application/pdf' },
    body: agentPdf,
  });
  assert.equal(tempDraftUp.status, 200);
  const tempDraftId = (await tempDraftUp.json()).submissionId;
  const delDraftRes = await fetch(`${BASE}/api/v1/submissions/${encodeURIComponent(tempDraftId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${rawApiKey}` },
  });
  assert.equal(delDraftRes.status, 200, `DELETE /api/v1/submissions/:id expected 200, got ${delDraftRes.status}`);
  // Deleting published submission must fail 409
  const delPubRes = await fetch(`${BASE}/api/v1/submissions/${encodeURIComponent(agentUpJson.submissionId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${rawApiKey}` },
  });
  assert.equal(delPubRes.status, 409, 'Deleting published submission must return 409');

  // Revoke API key and verify immediate 401
  const revokeAction = keyHtml.match(/action="(\/user\/api-keys\/key_[^"]+\/revoke)"/)?.[1];
  assert.ok(revokeAction, 'Revoke form action missing');
  const revKeyRes = await req(jar, revokeAction, {
    method: 'POST',
    body: new URLSearchParams({ csrf_token: sessionCsrf }),
  });
  assert.equal(revKeyRes.status, 302);
  const revokedCall = await fetch(`${BASE}/api/v1/papers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rawApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(revokedCall.status, 401, 'Revoked Bearer API key must immediately return 401');
  console.log(`  [PASS] Agent API (robots.txt, llms.txt, Bearer Key, Auto-Draft Upload -> POST /api/v1/papers -> ${agentPubJson.id}, Revoke -> 401)`);

  // 11. Authorized Batch Ingest API (if INGEST_API_KEY provided) + conflict rejection
  if (INGEST_KEY) {
    const batchId = `2612.${String(Math.floor(60000 + Math.random() * 30000))}`;
    const batchRes = await req(jar, '/api/v1/ingest/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${INGEST_KEY}` },
      body: JSON.stringify({
        papers: [
          {
            id: batchId,
            title: 'Batch Ingested Quantum Gravity Preprint',
            abstract: 'Testing high-throughput batch ingestion into D1 and FTS5.',
            authors: [{ name: 'Batch Tester' }],
            primaryCategory: 'hep-th',
            categories: ['hep-th', 'gr-qc'],
          },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.ingested, 1);
    assert.deepEqual((await (await req(jar, `/api/v1/papers/${batchId}`)).json()).ai_models, []);

    if (!IS_PROD_TARGET) {
      const ingest = async (extra) => (await req(jar, '/api/v1/ingest/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${INGEST_KEY}` },
        body: JSON.stringify({ allowOverwrite: true, papers: [{
          id: batchId, title: 'Model disclosure test', abstract: 'Batch metadata.',
          authors: [{ name: 'Grok 4' }], primaryCategory: 'hep-th', ...extra,
        }] }),
      })).json();
      const read = async () => (await req(jar, `/api/v1/papers/${batchId}v1`)).json();
      const synthetic = {
        id: '2612.79125',
        comments: 'SciScape (sciscape.io) | https://sciscape.io/p/b88809b53cc79ede44fa42731e56958efbf43811a430422e4754de9f639e2aa2',
      };
      for (const ai_models of [undefined, [], ['Explicit']]) {
        assert.ok((await ingest({ ...synthetic, ai_models })).rejected.includes(synthetic.id));
      }
      assert.ok((await ingest({ ai_models: 'invalid' })).rejected.includes(batchId));
      assert.ok((await ingest({ ai_models: [12] })).rejected.includes(batchId));
      assert.equal((await ingest({ ai_models: [model, model] })).ingested, 1);
      assert.equal((await ingest({})).ingested, 1);
      assert.deepEqual((await read()).ai_models, [model]);
      const register = (await (await req(jar, '/home3')).text()).split('id="register"')[1]?.split('</section>')[0];
      assert.ok(register?.includes(`searchtype=model&amp;query=${model}`));
      assert.ok(!register.includes('Grok 4'));
      const feed = await (await req(jar, `/api/query?search_query=model:${model}`)).text();
      assert.ok(feed.includes(`/abs/${batchId}v1`));
      assert.equal((await ingest({ ai_models: ['grok-4', model] })).ingested, 1);
      const credited = await (await req(jar, `/abs/${batchId}`)).text();
      const byline = credited.split('<div class="paper-credits">')[1].split('</div>')[0];
      assert.equal(byline.match(/>Grok 4<\/a>/g)?.length, 1);
      assert.ok(byline.includes('searchtype=author') && byline.includes(model));
      assert.ok(credited.split('<div class="metatable">')[1].includes('query=grok-4">Grok 4</a>'));
      assert.deepEqual((await read()).ai_models, ['grok-4', model]);
      assert.equal((await ingest({ authors: [], ai_models: [] })).ingested, 1);
      assert.deepEqual((await read()).authors, []);
      assert.deepEqual((await read()).ai_models, []);
    }

    // Duplicate ID without allowOverwrite MUST be rejected in conflicts!
    const dupRes = await req(jar, '/api/v1/ingest/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${INGEST_KEY}` },
      body: JSON.stringify({
        papers: [
          {
            id: batchId,
            title: 'Overwrite Attempt',
            abstract: 'Should conflict.',
            authors: [{ name: 'Batch Tester' }],
            primaryCategory: 'hep-th',
          },
        ],
      }),
    });
    const dupJson = await dupRes.json();
    assert.equal(dupJson.ingested, 0);
    assert.ok(dupJson.conflicts.includes(batchId), 'Duplicate batch ID must be reported in conflicts');
    console.log('  [PASS] Authorized Batch Ingest API + default ID conflict protection');
  }

  console.log('\nALL E2E CHECKS PASSED!');
}

run().catch((err) => {
  console.error('\nE2E FAILED:', err);
  process.exit(1);
});
