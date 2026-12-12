import { Hono, type Context } from 'hono';
import type { Env, IngestQueueMessage } from './types';
import { checkRateLimit, getSession, hashPassword, normalizeIpKey, randomToken } from './lib/auth';
import {
  applyPdfValidationResult,
  claimValidationJob,
  getLatestPapers,
  getPaperById,
  getPdfPointerCached,
  getPopulatedCategoryCounts,
  getPrevNextPaper,
  ingestPaperBatch,
  listPapersBySubject,
  parseIntParam,
  releaseValidationJobRetry,
  searchPapers,
  validatePaperVersionInR2,
  type SearchTerm,
} from './db/papers';
import { processBylinePdfs } from './db/byline-pdfs';
import { getHomeData } from './db/home';
import { ARCHIVE_MAP, ARXIV_GROUPS, CATEGORY_MAP, GROUP_MAP, GROUP_SEARCH_KEY } from './lib/taxonomy';
import { SEED_PAPERS } from './db/seed-data';
import {
  srcKeyForPaper,
  streamObjectFromR2,
  validatePdfInR2,
} from './lib/storage';
import { generateAcademicPdf, generateTexSource } from './lib/pdf-gen';
import {
  escXml,
  formatShortDate,
  generateBibtex,
  parseAuthors,
  parseCategories,
} from './lib/format';
import { renderDemoPage, renderHomePage } from './templates/home';
import { renderClassic2024HomePage } from './templates/classic2024';
import { renderHomeConcept } from './templates/home-concepts';
import { renderAbsPage } from './templates/abs';
import {
  defaultCatchupDateUtc,
  renderCatchupPage,
  renderListPage,
} from './templates/list';
import {
  renderAdvancedSearchPage,
  renderSimpleSearchPage,
  VERIFIED_FIELD_SET,
} from './templates/search';
import {
  renderErrorPage,
  renderStaticInfoPage,
} from './templates/info';
import { authRoutes } from './routes/auth';
import { submitRoutes } from './routes/submit';
import { apiRoutes, processReclaimEntry } from './routes/api';

const app = new Hono<{ Bindings: Env }>();

let seedAttempted = false;

/**
 * Lightweight cold-start bootstrap (STRICTLY gated on ALLOW_DEMO_SEED === 'true'):
 * - Production (`ALLOW_DEMO_SEED !== 'true'`) NEVER auto-seeds sample records or demo users.
 * - Local dev/demo mode seeds the sample catalog + demo account once when DB is empty.
 */
async function ensureSeeded(env: Env): Promise<void> {
  if (seedAttempted) return;
  seedAttempted = true;
  if (env.ALLOW_DEMO_SEED !== 'true') return;
  try {
    const anyPaper = await env.DB.prepare(`SELECT 1 as ok FROM papers LIMIT 1`).first<{ ok: number }>();
    if (!anyPaper) {
      await ingestPaperBatch(
        env,
        SEED_PAPERS.map((p) => ({ ...p, isSeed: true })),
        { allowOverwrite: true }
      );
    }
    const demoExists = await env.DB.prepare(`SELECT 1 as ok FROM users WHERE username = 'demo' LIMIT 1`).first();
    if (!demoExists) {
      const { hash, salt } = await hashPassword('demo1234');
      await env.DB.prepare(
        `INSERT OR IGNORE INTO users (
           id, username, email, password_hash, password_salt, role,
           first_name, last_name, affiliation, career_status, default_category, orcid,
           is_endorser, email_verified
         ) VALUES ('usr_demo', 'demo', 'demo@ai-rxiv.org', ?, ?, 'user', 'Ada', 'Lovelace', 'Open Science Institute', 'Researcher', 'cs.AI', '0000-0002-1825-0097', 1, 1)`
      )
        .bind(hash, salt)
        .run();
    }
  } catch {
    // Migrations may not be applied yet; leave seedAttempted=true to avoid per-request storms
  }
}

// Global security & cache-safety headers middleware (CSP, X-Frame-Options, nosniff, Referrer-Policy, private/no-store on auth routes, Vary: Cookie on HTML)
app.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (!path.startsWith('/static/') && path !== '/favicon.ico' && path !== '/favicon.svg' && path !== '/robots.txt' && path !== '/llms.txt') {
    await ensureSeeded(c.env);
  }
  // Protect single D1 shard from abusive crawler storms on listing, archive & catchup endpoints while staying pro-bot!
  if (path.startsWith('/list/') || path.startsWith('/archive/') || path.startsWith('/catchup')) {
    const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
    if (!(await checkRateLimit(c.env.DB, `list_ip:${ip}`, 240, 60))) {
      return c.text('Rate limit exceeded on listing endpoint. Please slow down slightly and retry.', 429);
    }
  }
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'SAMEORIGIN');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!c.res.headers.has('Content-Security-Policy')) {
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https://*.r2.cloudflarestorage.com; frame-ancestors 'self';"
    );
  }
  const isSensitiveRoute =
    path === '/user' ||
    path.startsWith('/user/') ||
    path === '/submit' ||
    path.startsWith('/submit/') ||
    path.startsWith('/show-email/') ||
    path === '/login' ||
    path === '/logout' ||
    path === '/register' ||
    path === '/forgot-password' ||
    path === '/reset-password' ||
    path.startsWith('/api/v1/keys') ||
    path.startsWith('/api/v1/uploads') ||
    path.startsWith('/api/v1/submissions');
  const ct = c.res.headers.get('content-type') ?? '';
  const isHtml = ct.includes('text/html');
  const personalized =
    isHtml &&
    (Boolean(c.req.header('Cookie')) ||
      Boolean(c.req.header('Authorization')) ||
      c.res.headers.has('Set-Cookie'));

  if (isSensitiveRoute || personalized) {
    c.header('Cache-Control', 'private, no-store');
    c.header('Pragma', 'no-cache');
  } else if (isHtml) {
    const existingVary = c.res.headers.get('vary') ?? '';
    if (!/\bcookie\b/i.test(existingVary)) {
      c.header('Vary', existingVary ? `${existingVary}, Cookie` : 'Cookie');
    }
  }

  const noIndex =
    isSensitiveRoute ||
    /^\/search(?:\/|$)/.test(path) ||
    /^\/catchup(?:\/|$)/.test(path) ||
    /^\/home[1-4]$/.test(path) ||
    path === '/classic' ||
    path === '/retro';
  if (noIndex && isHtml) {
    c.header('X-Robots-Tag', 'noindex, follow');
  }
});

// Global error handler — never leaks stack traces, returns styled AI-RXIV chrome or JSON
app.onError(async (err, c) => {
  const path = new URL(c.req.url).pathname;
  console.error('[ai-rxiv error]', path, err?.message || err);
  if (path.startsWith('/api/')) {
    return c.json({ error: 'Internal server error' }, 500);
  }
  const session = await getSession(c).catch(() => null);
  return c.html(
    renderErrorPage({
      status: 500,
      heading: 'Internal Server Error',
      message: 'An unexpected error occurred while processing your request. Please try again.',
      session,
    }),
    500
  );
});

// Styled 404 handler
app.notFound(async (c) => {
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/api/')) {
    return c.json({ error: 'Endpoint not found' }, 404);
  }
  const session = await getSession(c).catch(() => null);
  return c.html(
    renderErrorPage({
      status: 404,
      heading: 'Not Found',
      message: `The requested resource (${path}) was not found on AI-RXIV.`,
      session,
    }),
    404
  );
});

// Mount Auth, Submission, and API/OAI-PMH routes
app.route('/', authRoutes);
app.route('/', submitRoutes);
app.route('/', apiRoutes);

// Institutional banner endpoint expected by header.js
app.get('/institutional_banner', (c) => c.json({}));

// Machine-readable upload & API capabilities for autonomous agents
app.get('/api/v1/capabilities', (c) => {
  c.header('Cache-Control', 'public, max-age=300');
  return c.json({
    maxPdfBytes: Number(c.env.MAX_SUBMISSION_PDF_BYTES || 524_288_000),
    directUploadBytes: Number(c.env.MAX_DIRECT_UPLOAD_BYTES || 8_388_608),
    multipartChunkBytes: Number(c.env.MULTIPART_CHUNK_BYTES || 8_388_608),
    presignedUpload: Boolean(c.env.R2_ENDPOINT && c.env.R2_ACCESS_KEY_ID && c.env.R2_SECRET_ACCESS_KEY),
    emailVerificationRequired: c.env.REQUIRE_EMAIL_VERIFICATION === 'true',
  });
});

// Redirect legacy /favicon.ico cleanly to original SVG favicon
app.get('/favicon.ico', (c) => c.redirect('/favicon.svg', 301));

function publicOrigin(c: Context<{ Bindings: Env }>): string {
  try {
    return new URL(c.env.PUBLIC_ORIGIN || c.req.url).origin;
  } catch {
    return new URL(c.req.url).origin;
  }
}

function isValidListMode(mode: string): boolean {
  return /^(?:new|recent|current|\d{4}(?:-(?:0[1-9]|1[0-2]))?)$/.test(mode);
}

function getContactEmail(env: Env): string {
  const raw = (env as Env & { CONTACT_EMAIL?: string }).CONTACT_EMAIL;
  return typeof raw === 'string' ? raw.trim() : '';
}

function redirectWithoutView(c: Context<{ Bindings: Env }>): Response | null {
  const url = new URL(c.req.url);
  if (!url.searchParams.has('view')) return null;
  url.searchParams.delete('view');
  const qs = url.searchParams.toString();
  return c.redirect(qs ? `${url.pathname}?${qs}` : url.pathname, 301);
}

function isValidSubject(subject: string): boolean {
  return ARCHIVE_MAP.has(subject) || CATEGORY_MAP.has(subject) || GROUP_MAP.has(subject);
}

function isValidSearchScope(scope: string): boolean {
  return (
    ARCHIVE_MAP.has(scope) ||
    CATEGORY_MAP.has(scope) ||
    GROUP_MAP.has(scope) ||
    GROUP_MAP.has(`grp_${scope}`)
  );
}

// Homepage (Shows active populated categories only + live count; O(1) materialized counts!)
app.get('/', async (c) => {
  const [session, categoryCounts] = await Promise.all([
    getSession(c),
    getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
  ]);
  if (!session) c.header('Cache-Control', 'public, max-age=0, s-maxage=60');
  const countDisplay = c.env.PAPER_COUNT_DISPLAY || 'open-access';
  const hasContact = getContactEmail(c.env).length > 0;
  const origin = publicOrigin(c);
  return c.html(renderHomePage(session, countDisplay, categoryCounts, hasContact, origin));
});

// Dynamic Sharded Sitemaps at root scope (edge-cached via Workers Cache API; 5,000 URLs/shard)
const SITEMAP_SHARD_SIZE = 5000;

app.use('/sitemap*', async (c, next) => {
  if (c.req.method !== 'GET') return next();
  const url = new URL(c.req.url);
  url.search = '';
  const cacheKey = new Request(url.toString(), { method: 'GET' });
  const cache = (caches as unknown as { default?: Cache }).default;
  if (cache) {
    const hit = await cache.match(cacheKey).catch(() => undefined);
    if (hit) return new Response(hit.body, hit);
  }
  await next();
  if (
    cache &&
    c.res.status === 200 &&
    (c.res.headers.get('content-type') ?? '').includes('application/xml')
  ) {
    try {
      c.executionCtx.waitUntil(cache.put(cacheKey, c.res.clone()).catch(() => {}));
    } catch {
      // local test environments without executionCtx
    }
  }
});

app.get('/sitemap.xml', async (c) => {
  const origin = publicOrigin(c);
  const row = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total FROM papers WHERE status = 'published'`
  ).first<{ total: number }>();
  const totalPublished = Math.max(0, Number(row?.total ?? 0));
  const shardCount = Math.max(1, Math.ceil(totalPublished / SITEMAP_SHARD_SIZE));

  const locs = [`  <sitemap><loc>${escXml(origin)}/sitemap-categories.xml</loc></sitemap>`];
  for (let p = 1; p <= shardCount; p++) {
    locs.push(`  <sitemap><loc>${escXml(origin)}/sitemap-papers-${p}.xml</loc></sitemap>`);
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${locs.join('\n')}
</sitemapindex>`;
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
});

app.get('/sitemap-categories.xml', async (c) => {
  const origin = publicOrigin(c);
  const counts = await getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV);
  const byCat = counts.byCategory;

  const urls: string[] = [
    `  <url><loc>${escXml(origin)}/</loc><priority>1.0</priority></url>`,
    `  <url><loc>${escXml(origin)}/demo</loc></url>`,
    `  <url><loc>${escXml(origin)}/about</loc></url>`,
  ];

  for (const group of ARXIV_GROUPS) {
    for (const arch of group.archives) {
      const popCats = arch.categories.filter((cat) => (byCat.get(cat.id) ?? 0) >= 1);
      const archDirect = byCat.get(arch.id) ?? 0;
      if (popCats.length === 0 && archDirect < 1) continue;
      urls.push(`  <url><loc>${escXml(origin)}/list/${escXml(arch.id)}/recent</loc></url>`);
      for (const cat of popCats) {
        urls.push(`  <url><loc>${escXml(origin)}/list/${escXml(cat.id)}/recent</loc></url>`);
      }
    }
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`;
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
});

app.get('/:file{sitemap-papers-[0-9]+\\.xml}', async (c) => {
  const file = c.req.param('file');
  const m = /^sitemap-papers-(\d+)\.xml$/.exec(file);
  if (!m) {
    return c.text('Sitemap not found', 404);
  }
  const page = Number(m[1]);
  if (!Number.isInteger(page) || page < 1 || page > 1000) {
    return c.text('Sitemap shard out of range', 404);
  }
  const offset = (page - 1) * SITEMAP_SHARD_SIZE;
  const rowsRes = await c.env.DB.prepare(
    `SELECT id, COALESCE(NULLIF(updated_at, ''), announced_date) AS last_modified FROM papers
     WHERE status = 'published'
     ORDER BY announced_date DESC, id DESC
     LIMIT ? OFFSET ?`
  )
    .bind(SITEMAP_SHARD_SIZE, offset)
    .all<{ id: string; last_modified: string }>();

  const rows = rowsRes.results ?? [];
  if (rows.length === 0) {
    return c.text('Sitemap shard out of range', 404);
  }

  const origin = publicOrigin(c);
  const urls = rows.map(
    (r) =>
      `  <url><loc>${escXml(origin)}/abs/${escXml(r.id)}</loc><lastmod>${escXml(r.last_modified.slice(0, 10))}</lastmod></url>`
  );
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`;
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
});

// Preserve backwards-compatible 301 redirects from legacy /sitemaps/* paths
app.get('/sitemaps/categories.xml', (c) => c.redirect('/sitemap-categories.xml', 301));
app.get('/sitemaps/:file', (c) => {
  const m = /^papers-(\d+)\.xml$/.exec(c.req.param('file'));
  if (!m) return c.text('Sitemap not found', 404);
  return c.redirect(`/sitemap-papers-${m[1]}.xml`, 301);
});

// Homepage concept demos (/home1, /home2, /home3, /home4)
const handleHomeConcept = async (c: Context<{ Bindings: Env }>, n: 1 | 2 | 3 | 4) => {
  const [session, data] = await Promise.all([
    getSession(c),
    getHomeData(c.env.DB, c.env.CACHE_KV),
  ]);
  if (!session) c.header('Cache-Control', 'public, max-age=60');
  const hasContact = getContactEmail(c.env).length > 0;
  return c.html(renderHomeConcept(n, session, data, hasContact));
};

app.get('/home1', (c) => handleHomeConcept(c, 1));
app.get('/home2', (c) => handleHomeConcept(c, 2));
app.get('/home3', (c) => handleHomeConcept(c, 3));
app.get('/home4', (c) => handleHomeConcept(c, 4));

// 1:1 Rescued Classic 2024 arXiv Homepage (/classic & /retro)
const handleClassic2024 = async (c: Context<{ Bindings: Env }>) => {
  const [session, categoryCounts] = await Promise.all([
    getSession(c),
    getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
  ]);
  c.header('Cache-Control', 'no-cache');
  const hasContact = getContactEmail(c.env).length > 0;
  const origin = publicOrigin(c);
  const totalDisplay = categoryCounts.total > 0 ? categoryCounts.total.toLocaleString('en-US') : 'open-access';
  return c.html(renderClassic2024HomePage(session, totalDisplay, categoryCounts, hasContact, origin));
};
app.get('/classic', handleClassic2024);
app.get('/retro', handleClassic2024);

// Suggested Searches & Complete Taxonomy
app.get('/demo', async (c) => {
  const [session, categoryCounts] = await Promise.all([
    getSession(c),
    getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
  ]);
  const hasContact = getContactEmail(c.env).length > 0;
  return c.html(renderDemoPage(session, categoryCounts, hasContact));
});

// Homepage multi-form handler
app.get('/multi', (c) => {
  const group = c.req.query('group') || '';
  if (c.req.query('/catchup') !== undefined) {
    return c.redirect(group ? `/catchup?group=${encodeURIComponent(group)}` : '/catchup');
  }
  const searchKey = GROUP_SEARCH_KEY[group];
  if (searchKey) {
    return c.redirect(`/search/advanced?classification-${encodeURIComponent(searchKey)}=y`);
  }
  return c.redirect('/search/advanced');
});

// Abstract page (/abs/1706.03762, /abs/1706.03762v7, /abs/hep-th/9901001)
app.get('/abs/:id{.+}', async (c) => {
  const rawId = c.req.param('id');
  const hasContact = getContactEmail(c.env).length > 0;
  const found = await getPaperById(c.env, rawId);
  const session = await getSession(c);
  if (!found) {
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Article Not Found',
        message: `We could not find an AI-RXIV article matching "${rawId}".`,
        session,
        hasContact,
      }),
      404
    );
  }
  const { paper, versions, version } = found;
  const browseContext = c.req.query('context') || paper.primary_category;
  const { prevId, nextId } = await getPrevNextPaper(c.env.DB, paper.id, browseContext);
  const origin = new URL(c.req.url).origin;

  const html = renderAbsPage({
    paper,
    versions,
    activeVersion: version,
    browseContext,
    prevId,
    nextId,
    session,
    origin,
    hasContact,
  });

  if (!session) {
    c.header('Cache-Control', 'public, max-age=0, s-maxage=30');
  }
  return c.html(html);
});

// Prev/Next navigation handler (only redirects when a neighbour exists; never loops back to self)
app.get('/prevnext', async (c) => {
  const id = c.req.query('id') || '';
  const fn = c.req.query('function') || 'next';
  const context = c.req.query('context') || 'cs.AI';
  const hasContact = getContactEmail(c.env).length > 0;
  const { prevId, nextId } = await getPrevNextPaper(c.env.DB, id, context);
  const target = fn === 'prev' ? prevId : nextId;
  if (!target) {
    const session = await getSession(c);
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Not Found',
        message: `No ${fn === 'prev' ? 'previous' : 'next'} article exists in ${context}.`,
        session,
        hasContact,
      }),
      404
    );
  }
  return c.redirect(`/abs/${encodeURIComponent(target)}?context=${encodeURIComponent(context)}`);
});

// Strictly Read-Only, Edge-Cached HTTP Range + If-Range + ETag-Pinned PDF Streaming from Private Cloudflare R2
const handlePdfRequest = async (c: Context<{ Bindings: Env }>) => {
  const rawId = c.req.param('id') ?? '';
  const ptr = await getPdfPointerCached(c.env, rawId);
  if (!ptr) {
    return new Response('PDF not found', { status: 404 });
  }

  return streamObjectFromR2(c.req.raw, c.env.PDF_BUCKET, ptr.r2Key, {
    contentType: 'application/pdf',
    dispositionFilename: `${ptr.paperId}v${ptr.version}.pdf`,
    inline: true,
    // Immutable ONLY when a specific valid version was explicitly requested (e.g. /pdf/1706.03762v7)
    immutable: ptr.explicitVersion,
    expectedEtag: ptr.expectedEtag,
    // Synthetic in-memory seed fallback is STRICTLY disabled in production (fail-closed 404 on missing R2 object!)
    allowSeedFallback: ptr.isSeed && c.env.ALLOW_DEMO_SEED === 'true',
    waitUntil: (p) => {
      try {
        c.executionCtx.waitUntil(p);
      } catch {
        // non-worker test env
      }
    },
    fallbackGenerator: async () => {
      const found = await getPaperById(c.env, `${ptr.paperId}v${ptr.version}`);
      if (!found) throw new Error('Seed paper missing');
      const { paper, versions, version } = found;
      const vRow = versions.find((v) => v.version === version);
      return generateAcademicPdf({
        id: paper.id,
        version,
        title: paper.title,
        authors: parseAuthors(paper.authors_json).map((a) => a.name),
        primaryCategory: paper.primary_category,
        categories: parseCategories(paper.categories_json),
        abstract: paper.abstract,
        dateLabel: formatShortDate(vRow?.submitted_at ?? paper.updated_at),
        comments: paper.comments,
        journalRef: paper.journal_ref,
        doi: paper.doi,
      });
    },
  });
};

app.get('/pdf/:id{.+}', handlePdfRequest);
app.on('HEAD', '/pdf/:id{.+}', handlePdfRequest);

// Strictly Read-Only TeX/Source Download from R2 (enforces quarantine, withdrawal, and exact version match)
const handleSrcRequest = async (c: Context<{ Bindings: Env }>) => {
  const rawId = c.req.param('id') ?? '';
  const found = await getPaperById(c.env, rawId);
  if (!found) return c.text('Source not found', 404);
  const { paper, versions, version, explicitVersion } = found;
  const versionRow = versions.find((v) => v.version === version);
  // Strictly require a validated active version row for source downloads (never fail open on quarantined/pending version!)
  if (!versionRow) {
    return c.text('Source not found for requested version', 404);
  }
  if (
    versionRow.source_type === 'withdrawn' ||
    versionRow.validation_status !== 'valid' ||
    (!explicitVersion && paper.status === 'withdrawn')
  ) {
    return c.text('Source unavailable (article withdrawn or quarantined)', 404);
  }

  const r2Key = versionRow.src_r2_key || (paper.is_seed === 1 ? srcKeyForPaper(paper.id, version) : null);
  if (!r2Key) {
    return c.text('Source package not available for this version', 404);
  }

  const isGzip = r2Key.endsWith('.tar.gz') || r2Key.endsWith('.gz');
  const isSeed = paper.is_seed === 1;

  return streamObjectFromR2(c.req.raw, c.env.PDF_BUCKET, r2Key, {
    contentType: isSeed ? 'application/x-tex' : isGzip ? 'application/gzip' : 'application/octet-stream',
    dispositionFilename: isSeed ? `${paper.id}v${version}.tex` : `${paper.id}v${version}${isGzip ? '.tar.gz' : '.src'}`,
    inline: false,
    immutable: explicitVersion,
    allowSeedFallback: isSeed && c.env.ALLOW_DEMO_SEED === 'true',
    fallbackGenerator: async () =>
      generateTexSource({
        id: paper.id,
        version,
        title: paper.title,
        authors: parseAuthors(paper.authors_json).map((a) => a.name),
        primaryCategory: paper.primary_category,
        categories: parseCategories(paper.categories_json),
        abstract: paper.abstract,
        dateLabel: formatShortDate(versionRow?.submitted_at ?? paper.updated_at),
        comments: paper.comments,
        journalRef: paper.journal_ref,
        doi: paper.doi,
      }),
  });
};

app.get('/src/:id{.+}', handleSrcRequest);
app.on('HEAD', '/src/:id{.+}', handleSrcRequest);

// HTML full text is not built — return 404
app.get('/html/:id{.+}', async (c) => {
  const session = await getSession(c);
  const hasContact = getContactEmail(c.env).length > 0;
  return c.html(
    renderErrorPage({
      status: 404,
      heading: 'Not Found',
      message: 'HTML full text is not available on AI-RXIV. Papers are served as PDF.',
      session,
      hasContact,
    }),
    404
  );
});

// Format Selector Page -> 301 to canonical abstract page (preserving version if explicit)
app.get('/format/:id{.+}', async (c) => {
  const rawId = c.req.param('id');
  const found = await getPaperById(c.env, rawId);
  if (!found) {
    const session = await getSession(c);
    const hasContact = getContactEmail(c.env).length > 0;
    return c.html(
      renderErrorPage({ status: 404, heading: 'Not Found', message: 'Article not found.', session, hasContact }),
      404
    );
  }
  const suffix = found.explicitVersion ? `v${found.version}` : '';
  return c.redirect(`/abs/${found.paper.id}${suffix}`, 301);
});

// BibTeX Export Endpoint
app.get('/bibtex/:id{.+}', async (c) => {
  const found = await getPaperById(c.env, c.req.param('id'));
  if (!found) return c.text('Paper not found', 404);
  const origin = publicOrigin(c);
  return new Response(
    generateBibtex(found.paper, origin, found.explicitVersion ? found.version : undefined),
    {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    }
  );
});

// Subject Listings: /list?archive=cs&year=2026&month=12 and /list/:subject/:mode
app.get('/list', async (c) => {
  const archive = c.req.query('archive') || 'cs';
  if (!isValidSubject(archive)) {
    const session = await getSession(c);
    const hasContact = getContactEmail(c.env).length > 0;
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Not Found',
        message: `Unknown subject "${archive}".`,
        session,
        hasContact,
      }),
      404
    );
  }
  const year = c.req.query('year') || String(new Date().getUTCFullYear());
  const month = c.req.query('month') || 'all';
  const mode = month === 'all' ? year : `${year}-${month.padStart(2, '0')}`;
  return c.redirect(`/list/${encodeURIComponent(archive)}/${encodeURIComponent(mode)}`);
});

app.get('/list/:subject/:mode', async (c) => {
  const redir = redirectWithoutView(c);
  if (redir) return redir;

  const subject = c.req.param('subject');
  const mode = c.req.param('mode');
  const hasContact = getContactEmail(c.env).length > 0;

  if (!isValidSubject(subject)) {
    const session = await getSession(c);
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Not Found',
        message: `Unknown subject "${subject}".`,
        session,
        hasContact,
      }),
      404
    );
  }

  if (!isValidListMode(mode)) {
    const session = await getSession(c);
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Not Found',
        message: `Unknown listing period "${mode}".`,
        session,
        hasContact,
      }),
      404
    );
  }

  const skip = parseIntParam(c.req.query('skip'), 0, 0, 10_000);
  const show = c.req.query('show') ? parseIntParam(c.req.query('show'), 50, 1, 200) : undefined;
  const cursor = c.req.query('before') ?? undefined;
  const defaultAbs: 'show' | 'hide' = mode === 'new' ? 'show' : 'hide';
  const rawAbs = c.req.query('abstracts');
  const abstracts: 'show' | 'hide' =
    rawAbs === 'show' || rawAbs === 'hide' ? rawAbs : defaultAbs;

  const [session, result, categoryCounts] = await Promise.all([
    getSession(c),
    listPapersBySubject(c.env.DB, subject, mode, { skip, show, cursor }),
    getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
  ]);
  if (!session) {
    c.header('Cache-Control', 'public, max-age=0, s-maxage=60');
  }
  const origin = publicOrigin(c);
  return c.html(
    renderListPage(result, session, {
      origin,
      abstracts,
      byCategory: categoryCounts.byCategory,
      hasContact,
    })
  );
});

app.get('/list/:subject', async (c) => {
  const subject = c.req.param('subject');
  if (!isValidSubject(subject)) {
    const session = await getSession(c);
    const hasContact = getContactEmail(c.env).length > 0;
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Not Found',
        message: `Unknown subject "${subject}".`,
        session,
        hasContact,
      }),
      404
    );
  }
  return c.redirect(`/list/${encodeURIComponent(subject)}/recent`);
});

// Archive overview -> renders 200 with the unified ledger + canonical to /list/:a/recent
app.get('/archive/:archive', async (c) => {
  const redir = redirectWithoutView(c);
  if (redir) return redir;

  const archive = c.req.param('archive');
  const hasContact = getContactEmail(c.env).length > 0;
  if (!ARCHIVE_MAP.has(archive)) {
    const session = await getSession(c);
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Not Found',
        message: `Unknown archive "${archive}".`,
        session,
        hasContact,
      }),
      404
    );
  }

  const skip = parseIntParam(c.req.query('skip'), 0, 0, 10_000);
  const show = c.req.query('show') ? parseIntParam(c.req.query('show'), 50, 1, 200) : undefined;
  const cursor = c.req.query('before') ?? undefined;
  const abstracts: 'show' | 'hide' = c.req.query('abstracts') === 'show' ? 'show' : 'hide';

  const [session, result, categoryCounts] = await Promise.all([
    getSession(c),
    listPapersBySubject(c.env.DB, archive, 'recent', { skip, show, cursor }),
    getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
  ]);
  if (!session) {
    c.header('Cache-Control', 'public, max-age=0, s-maxage=60');
  }
  const origin = publicOrigin(c);
  return c.html(
    renderListPage(result, session, {
      canonical: `/list/${archive}/recent`,
      origin,
      abstracts,
      byCategory: categoryCounts.byCategory,
      hasContact,
    })
  );
});

// Catchup form & results
app.get('/catchup', async (c) => {
  const redir = redirectWithoutView(c);
  if (redir) return redir;

  const hasContact = getContactEmail(c.env).length > 0;
  const subject = c.req.query('subject');
  const date = c.req.query('date');
  if (subject && date) {
    if (!isValidSubject(subject)) {
      const session = await getSession(c);
      return c.html(
        renderErrorPage({ status: 404, heading: 'Not Found', message: `Unknown subject "${subject}".`, session, hasContact }),
        404
      );
    }
    const skip = parseIntParam(c.req.query('skip'), 0, 0, 10_000);
    const show = parseIntParam(c.req.query('show'), 50, 1, 200);
    const cursor = c.req.query('before') ?? undefined;
    const abstracts: 'show' | 'hide' = c.req.query('abstracts') === 'show' ? 'show' : 'hide';
    const [session, result, categoryCounts] = await Promise.all([
      getSession(c),
      listPapersBySubject(c.env.DB, subject, 'catchup', { dateFilter: date, skip, show, cursor }),
      getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
    ]);
    return c.html(
      renderListPage(result, session, {
        abstracts,
        byCategory: categoryCounts.byCategory,
        hasContact,
      })
    );
  }
  const [session, categoryCounts] = await Promise.all([
    getSession(c),
    getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
  ]);
  return c.html(renderCatchupPage(session, c.req.query('group'), subject, categoryCounts, hasContact));
});

app.get('/catchup/results', async (c) => {
  const redir = redirectWithoutView(c);
  if (redir) return redir;

  const hasContact = getContactEmail(c.env).length > 0;
  const subject = c.req.query('category') || c.req.query('subject') || c.req.query('group') || 'cs';
  if (!isValidSubject(subject)) {
    const session = await getSession(c);
    return c.html(
      renderErrorPage({ status: 404, heading: 'Not Found', message: `Unknown subject "${subject}".`, session, hasContact }),
      404
    );
  }
  const date = c.req.query('date') || defaultCatchupDateUtc();
  const skip = parseIntParam(c.req.query('skip'), 0, 0, 10_000);
  const show = parseIntParam(c.req.query('show'), 50, 1, 200);
  const cursor = c.req.query('before') ?? undefined;
  const abstracts: 'show' | 'hide' = c.req.query('abstracts') === 'show' ? 'show' : 'hide';
  const [session, result, categoryCounts] = await Promise.all([
    getSession(c),
    listPapersBySubject(c.env.DB, subject, 'catchup', { dateFilter: date, skip, show, cursor }),
    getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
  ]);
  const origin = new URL(c.req.url).origin;
  return c.html(
    renderListPage(result, session, {
      origin,
      abstracts,
      byCategory: categoryCounts.byCategory,
      hasContact,
    })
  );
});

// Advanced Search (IP rate-limited)
app.get('/search/advanced', async (c) => {
  const redir = redirectWithoutView(c);
  if (redir) return redir;

  const hasContact = getContactEmail(c.env).length > 0;
  const url = new URL(c.req.url);
  const sp = url.searchParams;

  const terms: SearchTerm[] = [];
  for (let i = 0; i < 10; i++) {
    const rawTerm = sp.get(`terms-${i}-term`);
    if (rawTerm !== null && rawTerm.trim().length > 0) {
      const field = sp.get(`terms-${i}-field`) || 'title';
      if (!VERIFIED_FIELD_SET.has(field)) {
        const session = await getSession(c);
        return c.html(
          renderErrorPage({
            status: 400,
            heading: 'Bad Request',
            message: `Unsupported search field "${field}".`,
            session,
            hasContact,
          }),
          400
        );
      }
      const rawOp = sp.get(`terms-${i}-operator`);
      const operator: 'AND' | 'OR' | 'NOT' = rawOp === 'OR' || rawOp === 'NOT' ? rawOp : 'AND';
      terms.push({ operator, term: rawTerm.trim(), field });
    }
  }

  const classifications: string[] = [];
  for (const key of ['computer_science', 'economics', 'eess', 'mathematics', 'physics', 'q_bio', 'q_biology', 'q_fin', 'q_finance', 'statistics']) {
    if (sp.get(`classification-${key}`) === 'y') classifications.push(key);
  }
  const physicsArchive = sp.get('classification-physics_archives') || 'all';

  const includeCrossList = sp.get('classification-include_cross_list') !== 'exclude';
  const dateFilter = (sp.get('date-filter_by') as 'all_dates' | 'past_12' | 'specific_year' | 'date_range') || 'all_dates';
  const year = sp.get('date-year') || '';
  const fromDate = sp.get('date-from_date') || '';
  const toDate = sp.get('date-to_date') || '';
  const dateType = (sp.get('date-date_type') as 'submitted_date' | 'announced_date_first') || 'submitted_date';
  const abstracts: 'show' | 'hide' = sp.get('abstracts') === 'hide' ? 'hide' : 'show';
  const size = parseIntParam(sp.get('size') ?? undefined, 50, 1, 200);
  const start = parseIntParam(sp.get('start') ?? undefined, 0, 0, 10_000);
  const rawOrder = sp.get('order');
  const order =
    rawOrder === 'announced_date_first' || rawOrder === '' || rawOrder === '-announced_date_first'
      ? rawOrder
      : '-announced_date_first';

  const hasExecuted = terms.length > 0;
  const [session, categoryCounts] = await Promise.all([
    getSession(c),
    getPopulatedCategoryCounts(c.env.DB, c.env.CACHE_KV),
  ]);

  if (hasExecuted) {
    const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
    if (!(await checkRateLimit(c.env.DB, `search_ip:${ip}`, 120, 60))) {
      return c.html(
        renderErrorPage({
          status: 429,
          heading: 'Too Many Requests',
          message: 'Search rate limit exceeded. Please wait a moment and try again.',
          session,
          hasContact,
        }),
        429
      );
    }
  }

  const result = hasExecuted
    ? await searchPapers(c.env.DB, {
        terms,
        classifications,
        physicsArchive,
        includeCrossList,
        dateFilter,
        year,
        fromDate,
        toDate,
        dateType,
        order,
        size,
        start,
      })
    : null;

  return c.html(
    renderAdvancedSearchPage({
      terms,
      classifications,
      physicsArchive,
      includeCrossList,
      dateFilter,
      year,
      fromDate,
      toDate,
      dateType,
      abstracts,
      size,
      start,
      order,
      rawSearchParams: sp,
      hasExecuted,
      result,
      categoryCounts,
      session,
      hasContact,
    })
  );
});

// Simple Search (/search, /search/, /search/:archive)
const handleSimpleSearch = async (c: Context<{ Bindings: Env }>, archive?: string) => {
  const redir = redirectWithoutView(c);
  if (redir) return redir;

  const hasContact = getContactEmail(c.env).length > 0;
  const session = await getSession(c);

  if (archive && !isValidSearchScope(archive)) {
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Not Found',
        message: `Unknown search archive "${archive}".`,
        session,
        hasContact,
      }),
      404
    );
  }

  const query = c.req.query('query') ?? '';
  const searchtype = c.req.query('searchtype') ?? 'all';
  if (!VERIFIED_FIELD_SET.has(searchtype)) {
    return c.html(
      renderErrorPage({
        status: 400,
        heading: 'Bad Request',
        message: `Unsupported search field "${searchtype}".`,
        session,
        hasContact,
      }),
      400
    );
  }

  const abstracts: 'show' | 'hide' = c.req.query('abstracts') === 'hide' ? 'hide' : 'show';
  const rawOrder = c.req.query('order');
  const order =
    rawOrder === 'announced_date_first' || rawOrder === '' || rawOrder === '-announced_date_first'
      ? rawOrder
      : '-announced_date_first';
  const size = parseIntParam(c.req.query('size'), 50, 1, 200);
  const start = parseIntParam(c.req.query('start'), 0, 0, 10_000);

  const hasExecuted = query.trim().length > 0;

  if (hasExecuted) {
    const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
    if (!(await checkRateLimit(c.env.DB, `search_ip:${ip}`, 120, 60))) {
      return c.html(
        renderErrorPage({
          status: 429,
          heading: 'Too Many Requests',
          message: 'Search rate limit exceeded. Please wait a moment and try again.',
          session,
          hasContact,
        }),
        429
      );
    }
  }

  const result = hasExecuted
    ? await searchPapers(c.env.DB, {
        query,
        searchtype,
        archive,
        order,
        size,
        start,
      })
    : null;

  return c.html(
    renderSimpleSearchPage({
      query,
      searchtype,
      abstracts,
      order,
      size,
      archive,
      hasExecuted,
      result,
      session,
      hasContact,
    })
  );
};

app.get('/search', (c) => handleSimpleSearch(c));
app.get('/search/', (c) => handleSimpleSearch(c));
app.get('/search/:archive', (c) => handleSimpleSearch(c, c.req.param('archive')));

// About, Help, Policies & Archive Statistics
app.get('/about', async (c) =>
  c.html(renderStaticInfoPage({ slug: 'about', session: await getSession(c), contactEmail: getContactEmail(c.env) }))
);
app.get('/about/not-yet', async (c) =>
  c.html(renderStaticInfoPage({ slug: 'not-yet', session: await getSession(c), contactEmail: getContactEmail(c.env) }))
);
app.get('/about/donate', (c) => c.redirect('/about', 301));
app.get('/about/major_funders', (c) => c.redirect('/about', 301));
app.get('/about/ourmembers', (c) => c.redirect('/about', 301));
app.get('/about/people', (c) => c.redirect('/about', 301));

app.get('/help', async (c) =>
  c.html(renderStaticInfoPage({ slug: 'help', session: await getSession(c), contactEmail: getContactEmail(c.env) }))
);
app.get('/help/status-of-features', (c) => c.redirect('/about/not-yet', 301));
app.get('/help/submit', async (c) =>
  c.html(renderStaticInfoPage({ slug: 'help-submit', session: await getSession(c), contactEmail: getContactEmail(c.env) }))
);
app.get('/help/api', async (c) =>
  c.html(renderStaticInfoPage({ slug: 'help-api', session: await getSession(c), contactEmail: getContactEmail(c.env) }))
);
app.get('/help/license', async (c) =>
  c.html(renderStaticInfoPage({ slug: 'help-license', session: await getSession(c), contactEmail: getContactEmail(c.env) }))
);
app.get('/help/contact', async (c) => {
  const contactEmail = getContactEmail(c.env);
  const session = await getSession(c);
  if (!contactEmail) {
    return c.html(
      renderErrorPage({
        status: 404,
        heading: 'Not Found',
        message: 'AI-RXIV does not currently publish a monitored contact address.',
        session,
        hasContact: false,
      }),
      404
    );
  }
  return c.html(renderStaticInfoPage({ slug: 'help-contact', session, contactEmail }));
});
app.get('/help/subscribe', async (c) => {
  const [session, latest] = await Promise.all([getSession(c), getLatestPapers(c.env.DB, 1)]);
  return c.html(
    renderStaticInfoPage({
      slug: 'help-subscribe',
      session,
      contactEmail: getContactEmail(c.env),
      samplePaperId: latest[0]?.id,
    })
  );
});
app.get('/help/web_accessibility', async (c) =>
  c.html(renderStaticInfoPage({ slug: 'help-accessibility', session: await getSession(c), contactEmail: getContactEmail(c.env) }))
);
app.get('/help/policies/privacy_policy', async (c) =>
  c.html(renderStaticInfoPage({ slug: 'help-privacy', session: await getSession(c), contactEmail: getContactEmail(c.env) }))
);
app.get('/help/:archive', async (c) => {
  const archive = c.req.param('archive');
  if (ARCHIVE_MAP.has(archive)) {
    return c.redirect(`/archive/${encodeURIComponent(archive)}`, 301);
  }
  const session = await getSession(c);
  const hasContact = getContactEmail(c.env).length > 0;
  return c.html(
    renderErrorPage({
      status: 404,
      heading: 'Not Found',
      message: `Unknown help topic "${archive}".`,
      session,
      hasContact,
    }),
    404
  );
});

app.get('/status', async (c) => {
  const [session, rows] = await Promise.all([
    getSession(c),
    c.env.DB.prepare(`SELECT name, value FROM site_counters WHERE name IN ('papers', 'ingest_jobs')`)
      .all<{ name: string; value: number }>(),
  ]);
  const map: Record<string, number> = {};
  for (const r of rows.results ?? []) map[r.name] = Number(r.value);

  return c.html(
    renderStaticInfoPage({
      slug: 'status',
      session,
      contactEmail: getContactEmail(c.env),
      stats: {
        papers: map.papers ?? 0,
        ingestJobs: map.ingest_jobs ?? 0,
      },
    })
  );
});

// Static Assets fallback with proper 404 chrome (or JSON for /api/*)
app.all('*', async (c) => {
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/api/')) {
    return c.json({ error: 'not found' }, 404);
  }
  if (c.env.ASSETS) {
    const assetRes = await c.env.ASSETS.fetch(c.req.raw);
    if (assetRes.status !== 404) {
      return assetRes;
    }
  }
  const session = await getSession(c).catch(() => null);
  const hasContact = getContactEmail(c.env).length > 0;
  return c.html(
    renderErrorPage({
      status: 404,
      heading: 'Not Found',
      message: `The requested URL ${path} was not found.`,
      session,
      hasContact,
    }),
    404
  );
});

export default {
  fetch: app.fetch,

  /**
   * Batched Cloudflare Queue Consumer:
   * - Validates PDFs in R2 with O(1) memory (< 16KB per PDF)
   * - Updates papers, paper_versions, category_day_counts (on rejection!), and ingest_jobs atomically
   * - Conditions every `papers` update on `(id, latest_version, pdf_r2_key)` and `status != 'withdrawn'`
   */
  async queue(batch: MessageBatch<IngestQueueMessage>, env: Env): Promise<void> {
    for (const msg of batch.messages) {
      // Scale-out delayed R2 reclaim jobs (dispatched from presign complete/abort; cron Phase 4 remains durable backstop!)
      if (msg.body?.jobType === 'reclaim_r2' && typeof msg.body.r2Key === 'string' && msg.body.r2Key) {
        try {
          const done = await processReclaimEntry(env, msg.body.r2Key);
          if (done) {
            // Once staging reclaim confirms deletion past settlement grace (15m after presign expiry, with R2 1d lifecycle active),
            // clear `staging_r2_key` so terminal upload history can be pruned cleanly without waiting on cron Phase 5a!
            if (msg.body.r2Key.startsWith('staging/')) {
              await env.DB.prepare(
                `UPDATE multipart_uploads SET staging_r2_key = NULL, updated_at = datetime('now')
                 WHERE staging_r2_key = ? AND status IN ('completed', 'aborted')
                   AND staging_expires_at_ms < ?`
              )
                .bind(msg.body.r2Key, Date.now() - 900_000)
                .run()
                .catch(() => {});
            }
            msg.ack();
          } else {
            msg.retry({ delaySeconds: 120 });
          }
        } catch {
          msg.retry({ delaySeconds: 120 });
        }
        continue;
      }

      // Scale-out per-upload 1h expiry (dispatched at upload init; cron Phase 2a remains durable backstop!)
      if (msg.body?.jobType === 'expire_upload' && typeof msg.body.uploadId === 'string' && msg.body.uploadId) {
        const expClaim = `qx_${randomToken(12)}`;
        const abortDoneToken = `ad_${randomToken(12)}`;
        const doneGuard = `EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'aborted' AND claim_token = ?)`;
        try {
          const claimed = await env.DB.prepare(
            `UPDATE multipart_uploads
             SET status = 'aborting', claim_token = ?, updated_at = datetime('now')
             WHERE upload_id = ? AND status IN ('in_progress', 'assembled') AND updated_at < datetime('now', '-1 hour')
             RETURNING upload_id, upload_protocol, r2_key, staging_r2_key, staging_expires_at_ms, reserved_bytes, staging_reserved_bytes, user_id, assembled_etag, uploaded_parts_json`
          )
            .bind(expClaim, msg.body.uploadId)
            .first<{
              upload_id: string;
              upload_protocol: string;
              r2_key: string;
              staging_r2_key: string | null;
              staging_expires_at_ms: number | null;
              reserved_bytes: number;
              staging_reserved_bytes: number;
              user_id: string;
              assembled_etag: string | null;
              uploaded_parts_json: string;
            }>();
          if (!claimed) {
            // If upload is still active (parts were uploaded recently, refreshing updated_at), re-schedule successor expiry!
            const activeCheck = await env.DB.prepare(
              `SELECT status, updated_at FROM multipart_uploads WHERE upload_id = ?`
            )
              .bind(msg.body.uploadId)
              .first<{ status: string; updated_at: string }>();
            if (activeCheck && (activeCheck.status === 'in_progress' || activeCheck.status === 'assembled') && env.INGEST_QUEUE) {
              const lastMs = Date.parse(activeCheck.updated_at.includes('T') ? activeCheck.updated_at : `${activeCheck.updated_at.replace(' ', 'T')}Z`);
              const remSec = Number.isFinite(lastMs) ? Math.ceil((lastMs + 3_660_000 - Date.now()) / 1000) : 3660;
              await env.INGEST_QUEUE.send(
                { jobType: 'expire_upload', uploadId: msg.body.uploadId },
                { delaySeconds: Math.min(43_200, Math.max(60, remSec)) }
              ).catch(() => {});
            }
            msg.ack();
            continue;
          }
          const nowMs = Date.now();
          if (claimed.upload_protocol === 'presign') {
            const readyAfter = Number(claimed.staging_expires_at_ms ?? nowMs) + 900_000;
            const hasPromotedDest = Boolean(claimed.assembled_etag);
            const stmts: D1PreparedStatement[] = [
              env.DB.prepare(
                `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, staging_reserved_bytes = 0, updated_at = datetime('now')
                 WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
              ).bind(abortDoneToken, claimed.upload_id, expClaim),
            ];
            if (hasPromotedDest) {
              const destReadyAfter = claimed.assembled_etag === 'pending' ? nowMs + 900_000 : 0;
              stmts.push(
                env.DB.prepare(
                  `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                   SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
                   ON CONFLICT(r2_key) DO UPDATE SET
                     user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                     bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                     ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                     token = excluded.token, rev = r2_reclaims.rev + 1`
                ).bind(claimed.r2_key, claimed.user_id, claimed.reserved_bytes, destReadyAfter, `rc_${randomToken(12)}`, claimed.upload_id, abortDoneToken)
              );
            }
            const stagingBytes = hasPromotedDest
              ? Number(claimed.staging_reserved_bytes)
              : Number(claimed.reserved_bytes) + Number(claimed.staging_reserved_bytes);
            if (claimed.staging_r2_key && stagingBytes > 0) {
              stmts.push(
                env.DB.prepare(
                  `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                   SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
                   ON CONFLICT(r2_key) DO UPDATE SET
                     user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                     bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                     ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                     token = excluded.token, rev = r2_reclaims.rev + 1`
                ).bind(claimed.staging_r2_key, claimed.user_id, stagingBytes, readyAfter, `rc_${randomToken(12)}`, claimed.upload_id, abortDoneToken)
              );
            } else if (stagingBytes > 0) {
              stmts.push(
                env.DB.prepare(
                  `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${doneGuard}`
                ).bind(stagingBytes, claimed.user_id, claimed.upload_id, abortDoneToken)
              );
            }
            await env.DB.batch(stmts);
            if (hasPromotedDest) await processReclaimEntry(env, claimed.r2_key).catch(() => {});
            if (claimed.staging_r2_key) {
              if (nowMs >= readyAfter) {
                await processReclaimEntry(env, claimed.staging_r2_key).catch(() => {});
              } else if (env.INGEST_QUEUE) {
                const dSec = Math.min(43_200, Math.max(60, Math.ceil((readyAfter - nowMs) / 1000) + 5));
                await env.INGEST_QUEUE.send({ jobType: 'reclaim_r2', r2Key: claimed.staging_r2_key }, { delaySeconds: dSec }).catch(() => {});
              }
            }
          } else {
            const hasFrozenMpManifest = Boolean(claimed.uploaded_parts_json && claimed.uploaded_parts_json !== '[]');
            let abortConfirmed = false;
            let completedExists = false;
            const preHead = await env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
            if (preHead) {
              completedExists = true;
            } else if (preHead === null) {
              try {
                await env.PDF_BUCKET.resumeMultipartUpload(claimed.r2_key, claimed.upload_id).abort();
                abortConfirmed = true;
              } catch (err) {
                const postHead = await env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
                if (postHead) completedExists = true;
                else if (postHead === null && /NoSuchUpload|does not exist|10024|404|not found/i.test(String(err))) abortConfirmed = true;
              }
            }
            if (completedExists || (abortConfirmed && hasFrozenMpManifest)) {
              const destReadyAfter = !completedExists && hasFrozenMpManifest ? nowMs + 900_000 : 0;
              await env.DB.batch([
                env.DB.prepare(
                  `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, updated_at = datetime('now')
                   WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
                ).bind(abortDoneToken, claimed.upload_id, expClaim),
                env.DB.prepare(
                  `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                   SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
                   ON CONFLICT(r2_key) DO UPDATE SET
                     user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                     bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                     ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                     token = excluded.token, rev = r2_reclaims.rev + 1`
                ).bind(claimed.r2_key, claimed.user_id, claimed.reserved_bytes, destReadyAfter, `rc_${randomToken(12)}`, claimed.upload_id, abortDoneToken),
              ]);
              if (destReadyAfter === 0) {
                await processReclaimEntry(env, claimed.r2_key).catch(() => {});
              } else if (env.INGEST_QUEUE) {
                await env.INGEST_QUEUE.send({ jobType: 'reclaim_r2', r2Key: claimed.r2_key }, { delaySeconds: 905 }).catch(() => {});
              }
            } else if (abortConfirmed) {
              const stmts: D1PreparedStatement[] = [
                env.DB.prepare(
                  `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, updated_at = datetime('now')
                   WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
                ).bind(abortDoneToken, claimed.upload_id, expClaim),
              ];
              if (claimed.reserved_bytes > 0) {
                stmts.push(
                  env.DB.prepare(
                    `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${doneGuard}`
                  ).bind(claimed.reserved_bytes, claimed.user_id, claimed.upload_id, abortDoneToken)
                );
              }
              await env.DB.batch(stmts);
            }
          }
          msg.ack();
        } catch {
          msg.retry({ delaySeconds: 120 });
        }
        continue;
      }

      const jobId = msg.body?.jobId;
      if (!jobId || typeof jobId !== 'string') {
        msg.ack();
        continue;
      }
      const leaseToken = `q_${randomToken(10)}`;
      const brokerAttempt = msg.attempts ?? 1;
      const isFinalBrokerAttempt = brokerAttempt >= 6;
      try {
        // Execute strictly from the DURABLE D1 job row returned by claimValidationJob (NEVER trust untrusted msg.body fields!)
        const claimed = await claimValidationJob(env.DB, jobId, leaseToken);
        if (claimed.status === 'terminal') {
          msg.ack();
          continue;
        }
        if (claimed.status === 'deferred') {
          if (isFinalBrokerAttempt) {
            // ONLY settle terminal if NO other live consumer holds a fresh lease AND no future retry backoff is reserved!
            const settled = await env.DB.prepare(
              `UPDATE ingest_jobs
               SET status = 'failed', attempts = attempts + 1, lease_token = NULL, next_attempt_at = NULL,
                   error = 'Validation deferred through final broker delivery; routed to DLQ',
                   completed_at = datetime('now'), updated_at = datetime('now')
               WHERE id = ? AND status = 'queued'
                 AND (lease_token IS NULL OR updated_at IS NULL OR updated_at < datetime('now', '-5 minutes'))
                 AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))`
            )
              .bind(jobId)
              .run();
            if (settled.meta && settled.meta.changes > 0) {
              msg.retry({ delaySeconds: 5 });
            } else {
              msg.ack();
            }
          } else {
            msg.retry({ delaySeconds: 60 });
          }
          continue;
        }
        const job = claimed.job;
        if (job.jobType === 'validate_pdf') {
          let payload: { version?: number; r2Key?: string } = {};
          try {
            payload = JSON.parse(job.payloadJson) as { version?: number; r2Key?: string };
          } catch {
            payload = {};
          }
          if (!payload.r2Key || !payload.version) {
            await env.DB.prepare(
              `UPDATE ingest_jobs
               SET status = 'failed', attempts = attempts + 1, lease_token = NULL, next_attempt_at = NULL,
                   error = 'Malformed validate_pdf job payload', completed_at = datetime('now'), updated_at = datetime('now')
               WHERE id = ? AND status = 'queued' AND lease_token = ?`
            )
              .bind(job.id, leaseToken)
              .run();
            msg.ack();
            continue;
          }
          const { res, observedVersionSha, observedParentSha, observedSizeBytes } = await validatePaperVersionInR2(
            env,
            job.paperId,
            payload.version,
            payload.r2Key
          );
          const outcome = await applyPdfValidationResult(env.DB, {
            jobId: job.id,
            leaseToken,
            paperId: job.paperId,
            version: payload.version,
            r2Key: payload.r2Key,
            observedVersionSha,
            observedParentSha,
            observedSizeBytes,
            res,
            cacheKv: env.CACHE_KV,
            brokerManagedRetries: true,
            brokerFinalAttempt: isFinalBrokerAttempt,
          });
          if (outcome === 'retry') {
            msg.retry({ delaySeconds: isFinalBrokerAttempt ? 5 : 60 });
            continue;
          }
          msg.ack();
        } else {
          await env.DB.prepare(
            `UPDATE ingest_jobs
             SET status = 'failed', attempts = attempts + 1, lease_token = NULL, next_attempt_at = NULL,
                 error = ?, completed_at = datetime('now'), updated_at = datetime('now')
             WHERE id = ? AND status = 'queued' AND lease_token = ?`
          )
            .bind(`Unsupported job type: ${job.jobType}`, job.id, leaseToken)
            .run();
          console.error('[unsupported queue job]', job.id, job.jobType);
          msg.ack();
        }
      } catch (err) {
        const delaySec = Math.min(300, 15 * Math.pow(2, Math.max(0, brokerAttempt - 1)));
        // Leave D1 `status = 'queued'` while broker retries remain so redeliveries never ack prematurely;
        // with `max_retries: 5`, Cloudflare Queues delivers 6 total attempts (attempts 1..6);
        // mark D1 terminal ONLY on the final broker attempt (`>= 6`) and still call `msg.retry()` to route to DLQ!
        await releaseValidationJobRetry(
          env.DB,
          jobId,
          leaseToken,
          String(err),
          Math.max(5, delaySec - 2),
          false,
          isFinalBrokerAttempt
        ).catch(() => {});
        msg.retry({ delaySeconds: isFinalBrokerAttempt ? 5 : delaySec });
      }
    }
  },

  /**
   * 10-Minute Cron Housekeeping (every 10 minutes):
   * - Budget-capped & phase-isolated (runs financial/quota recovery BEFORE R2-heavy validation!)
   * - Phase 1a/1b: Unlock stale `publishing` claims (> 5m, standalone), bounded prune old uploads & expired auth rows
   * - Phase 2a/2b: Reclaim stale `in_progress` (> 1h, LIMIT 20) and stuck `completing`/`aborting` (> 15m, LIMIT 20)
   * - Phase 3: Process due `r2_reclaims` (LIMIT 60, non-reusable `token` CAS + exponential backoff)
   * - Phase 4a/4b: Post-expiry staging sweep (LIMIT 25) + 30-day abandoned draft expiry (LIMIT 25)
   * - Phase 5 (runs last, bounded R2 budget): Drain durable validation outbox (FIFO, exclusive lease, LIMIT 3 => <= 387 R2 ops)
   */
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    // A separate invocation keeps PDF repairs out of the housekeeping R2 budget.
    if (_event.cron === '*/5 * * * *') return processBylinePdfs(env);
    const now = Date.now();
    const cronClaim = `cr_${randomToken(12)}`;
    const doneGuard = `EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'aborted' AND claim_token = ?)`;

    // Phase 1a: Unlock stale `publishing` claims (> 5m) in its OWN standalone statement so delete errors can NEVER roll it back!
    try {
      await env.DB.prepare(
        `UPDATE submissions SET status = 'files_uploaded', publish_claim_id = NULL, updated_at = datetime('now')
         WHERE status = 'publishing' AND updated_at < datetime('now', '-5 minutes')`
      ).run();
    } catch (err) {
      console.error('[cron phase 1a error]', err);
    }

    // Phase 1b: Bounded prune of terminal upload history (> 7d, up to 5x500=2500/tick = 360k/day) & expired auth/rate-limit rows
    try {
      for (let prunePass = 0; prunePass < 5; prunePass++) {
        const pruneRes = await env.DB.prepare(
          `DELETE FROM multipart_uploads
           WHERE upload_id IN (
             SELECT upload_id FROM multipart_uploads
             WHERE (status = 'completed' OR (status = 'aborted' AND r2_reconciled = 1))
               AND staging_r2_key IS NULL AND updated_at < datetime('now', '-7 days')
             LIMIT 500
           )`
        ).run();
        if (!pruneRes.meta || (pruneRes.meta.changes ?? 0) < 500) break;
      }
      await env.DB.batch([
        env.DB.prepare(
          `DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at_ms < ? LIMIT 500)`
        ).bind(now),
        env.DB.prepare(
          `DELETE FROM password_reset_tokens WHERE token_hash IN (SELECT token_hash FROM password_reset_tokens WHERE expires_at_ms < ? OR used = 1 LIMIT 500)`
        ).bind(now),
        env.DB.prepare(
          `DELETE FROM email_verification_tokens WHERE token_hash IN (SELECT token_hash FROM email_verification_tokens WHERE expires_at_ms < ? OR used = 1 LIMIT 500)`
        ).bind(now),
        env.DB.prepare(
          `DELETE FROM rate_limits WHERE bucket_key IN (SELECT bucket_key FROM rate_limits WHERE expires_at_ms < ? LIMIT 500)`
        ).bind(now),
      ]);
    } catch (err) {
      console.error('[cron phase 1b error]', err);
    }

    // Phase 2a: Reclaim inactive in_progress / abandoned assembled uploads (> 1 hour, LIMIT 20)
    try {
      const inProgCandidates = await env.DB.prepare(
        `SELECT upload_id FROM multipart_uploads
         WHERE status IN ('in_progress', 'assembled') AND updated_at < datetime('now', '-1 hour')
         ORDER BY updated_at ASC
         LIMIT 20`
      ).all<{ upload_id: string }>();

      for (const cRow of inProgCandidates.results ?? []) {
        const abortDoneToken = `ad_${randomToken(12)}`;
        const claimed = await env.DB.prepare(
          `UPDATE multipart_uploads
           SET status = 'aborting', claim_token = ?, updated_at = datetime('now')
           WHERE upload_id = ? AND status IN ('in_progress', 'assembled') AND updated_at < datetime('now', '-1 hour')
           RETURNING upload_id, upload_protocol, r2_key, staging_r2_key, staging_expires_at_ms, reserved_bytes, staging_reserved_bytes, user_id, created_at, assembled_etag, uploaded_parts_json`
        )
          .bind(cronClaim, cRow.upload_id)
          .first<{
            upload_id: string;
            upload_protocol: string;
            r2_key: string;
            staging_r2_key: string | null;
            staging_expires_at_ms: number | null;
            reserved_bytes: number;
            staging_reserved_bytes: number;
            user_id: string;
            created_at: string;
            assembled_etag: string | null;
            uploaded_parts_json: string;
          }>();
        if (!claimed) continue;

        if (claimed.upload_protocol === 'presign') {
          // Consistent +15-min settlement grace past presign expiry everywhere; if destination object was promoted, reclaim BOTH keys!
          const readyAfter = Number(claimed.staging_expires_at_ms ?? now) + 900_000;
          const hasPromotedDest = Boolean(claimed.assembled_etag);
          const stmts: D1PreparedStatement[] = [
            env.DB.prepare(
              `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, staging_reserved_bytes = 0, updated_at = datetime('now')
               WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
            ).bind(abortDoneToken, claimed.upload_id, cronClaim),
          ];
          if (hasPromotedDest) {
            const destReadyAfter = claimed.assembled_etag === 'pending' ? now + 900_000 : 0;
            stmts.push(
              env.DB.prepare(
                `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                 SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
                 ON CONFLICT(r2_key) DO UPDATE SET
                   user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                   bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                   ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                   token = excluded.token,
                   rev = r2_reclaims.rev + 1`
              ).bind(claimed.r2_key, claimed.user_id, claimed.reserved_bytes, destReadyAfter, `rc_${randomToken(12)}`, claimed.upload_id, abortDoneToken)
            );
          }
          const stagingBytes = hasPromotedDest
            ? Number(claimed.staging_reserved_bytes)
            : Number(claimed.reserved_bytes) + Number(claimed.staging_reserved_bytes);
          if (claimed.staging_r2_key && stagingBytes > 0) {
            stmts.push(
              env.DB.prepare(
                `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                 SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
                 ON CONFLICT(r2_key) DO UPDATE SET
                   user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                   bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                   ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                   token = excluded.token,
                   rev = r2_reclaims.rev + 1`
              ).bind(claimed.staging_r2_key, claimed.user_id, stagingBytes, readyAfter, `rc_${randomToken(12)}`, claimed.upload_id, abortDoneToken)
            );
          } else if (stagingBytes > 0) {
            stmts.push(
              env.DB.prepare(
                `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${doneGuard}`
              ).bind(stagingBytes, claimed.user_id, claimed.upload_id, abortDoneToken)
            );
          }
          await env.DB.batch(stmts);
        } else {
          // ALWAYS check head(r2_key) FIRST; if completion was ever issued (`uploaded_parts_json != '[]'`),
          // route `reserved_bytes` to delayed `r2_reclaims` rather than refunding immediately on mp.abort()!
          const hasFrozenMpManifest = Boolean(claimed.uploaded_parts_json && claimed.uploaded_parts_json !== '[]');
          let abortConfirmed = false;
          let completedExists = false;
          const preHead = await env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
          if (preHead) {
            completedExists = true;
          } else if (preHead === null) {
            try {
              await env.PDF_BUCKET.resumeMultipartUpload(claimed.r2_key, claimed.upload_id).abort();
              abortConfirmed = true;
            } catch (err) {
              const postHead = await env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
              if (postHead) {
                completedExists = true;
              } else if (postHead === null && /NoSuchUpload|does not exist|10024|404|not found/i.test(String(err))) {
                abortConfirmed = true;
              }
            }
          }
          if (completedExists || (abortConfirmed && hasFrozenMpManifest)) {
            const destReadyAfter = !completedExists && hasFrozenMpManifest ? now + 900_000 : 0;
            await env.DB.batch([
              env.DB.prepare(
                `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, updated_at = datetime('now')
                 WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
              ).bind(abortDoneToken, claimed.upload_id, cronClaim),
              env.DB.prepare(
                `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                 SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
                 ON CONFLICT(r2_key) DO UPDATE SET
                   user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                   bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                   ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                   token = excluded.token,
                   rev = r2_reclaims.rev + 1`
              ).bind(claimed.r2_key, claimed.user_id, claimed.reserved_bytes, destReadyAfter, `rc_${randomToken(12)}`, claimed.upload_id, abortDoneToken),
            ]);
          } else if (abortConfirmed) {
            const stmts: D1PreparedStatement[] = [
              env.DB.prepare(
                `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, updated_at = datetime('now')
                 WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
              ).bind(abortDoneToken, claimed.upload_id, cronClaim),
            ];
            if (claimed.reserved_bytes > 0) {
              stmts.push(
                env.DB.prepare(
                  `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${doneGuard}`
                ).bind(claimed.reserved_bytes, claimed.user_id, claimed.upload_id, abortDoneToken)
              );
            }
            await env.DB.batch(stmts);
          }
        }
      }
    } catch (err) {
      console.error('[cron phase 3a error]', err);
    }

    // Phase 3b: Recover uploads stranded in `completing` or `aborting` (> 15 minutes old, LIMIT 20)
    try {
      const stuckCandidates = await env.DB.prepare(
        `SELECT upload_id FROM multipart_uploads
         WHERE status IN ('completing', 'aborting') AND updated_at < datetime('now', '-15 minutes')
         ORDER BY updated_at ASC
         LIMIT 20`
      ).all<{ upload_id: string }>();

      for (const row of stuckCandidates.results ?? []) {
        const abortDoneToken = `ad_${randomToken(12)}`;
        const completeDoneToken = `cd_${randomToken(12)}`;
        const s = await env.DB.prepare(
          `UPDATE multipart_uploads
           SET status = 'aborting', claim_token = ?, updated_at = datetime('now')
           WHERE upload_id = ? AND status IN ('completing', 'aborting') AND updated_at < datetime('now', '-15 minutes')
           RETURNING upload_id, upload_protocol, r2_key, staging_r2_key, staging_expires_at_ms, reserved_bytes, staging_reserved_bytes, user_id, created_at`
        )
          .bind(cronClaim, row.upload_id)
          .first<{
            upload_id: string;
            upload_protocol: string;
            r2_key: string;
            staging_r2_key: string | null;
            staging_expires_at_ms: number | null;
            reserved_bytes: number;
            staging_reserved_bytes: number;
            user_id: string;
            created_at: string;
          }>();
        if (!s) continue;

        const [subRef, verRef] = await Promise.all([
          env.DB.prepare(`SELECT 1 AS ok FROM submissions WHERE pdf_r2_key = ? OR src_r2_key = ? LIMIT 1`)
            .bind(s.r2_key, s.r2_key)
            .first<{ ok: number }>(),
          env.DB.prepare(`SELECT 1 AS ok FROM paper_versions WHERE pdf_r2_key = ? OR src_r2_key = ? LIMIT 1`)
            .bind(s.r2_key, s.r2_key)
            .first<{ ok: number }>(),
        ]);

        if (subRef || verRef) {
          const compGuard = `EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'completed' AND claim_token = ?)`;
          const stmts: D1PreparedStatement[] = [
            env.DB.prepare(
              `UPDATE multipart_uploads SET status = 'completed', claim_token = ?, reserved_bytes = 0, staging_reserved_bytes = 0, updated_at = datetime('now')
               WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
            ).bind(completeDoneToken, s.upload_id, cronClaim),
          ];
          if (s.upload_protocol === 'presign' && s.staging_reserved_bytes > 0) {
            if (s.staging_r2_key) {
              stmts.push(
                env.DB.prepare(
                  `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                   SELECT ?, ?, ?, ?, ? WHERE ${compGuard}
                   ON CONFLICT(r2_key) DO UPDATE SET
                     user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                     bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                     ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                     token = excluded.token,
                     rev = r2_reclaims.rev + 1`
                ).bind(s.staging_r2_key, s.user_id, s.staging_reserved_bytes, Number(s.staging_expires_at_ms ?? now) + 900_000, `rc_${randomToken(12)}`, s.upload_id, completeDoneToken)
              );
            } else {
              stmts.push(
                env.DB.prepare(
                  `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${compGuard}`
                ).bind(s.staging_reserved_bytes, s.user_id, s.upload_id, completeDoneToken)
              );
            }
          }
          await env.DB.batch(stmts);
        } else {
          if (s.upload_protocol === 'multipart') {
            let abortOk = false;
            let objExists = false;
            const preHead = await env.PDF_BUCKET.head(s.r2_key).catch(() => undefined);
            if (preHead) {
              objExists = true;
            } else if (preHead === null) {
              try {
                await env.PDF_BUCKET.resumeMultipartUpload(s.r2_key, s.upload_id).abort();
                abortOk = true;
              } catch (err) {
                const postHead = await env.PDF_BUCKET.head(s.r2_key).catch(() => undefined);
                if (postHead) {
                  objExists = true;
                } else if (postHead === null && /NoSuchUpload|does not exist|10024|404|not found/i.test(String(err))) {
                  abortOk = true;
                }
              }
            }
            if (!abortOk && !objExists) continue; // keep reservation & retry next 10-min tick on ambiguous errors!
          }

          const finalReadyAfter = now + 900_000;
          const stagingReadyAfter = Number(s.staging_expires_at_ms ?? now) + 900_000;
          const stmts: D1PreparedStatement[] = [
            env.DB.prepare(
              `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, staging_reserved_bytes = 0, updated_at = datetime('now')
               WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
            ).bind(abortDoneToken, s.upload_id, cronClaim),
          ];
          if (s.reserved_bytes > 0) {
            stmts.push(
              env.DB.prepare(
                `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                 SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
                 ON CONFLICT(r2_key) DO UPDATE SET
                   user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                   bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                   ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                   token = excluded.token,
                   rev = r2_reclaims.rev + 1`
              ).bind(s.r2_key, s.user_id, s.reserved_bytes, finalReadyAfter, `rc_${randomToken(12)}`, s.upload_id, abortDoneToken)
            );
          }
          if (s.upload_protocol === 'presign' && s.staging_reserved_bytes > 0) {
            if (s.staging_r2_key) {
              stmts.push(
                env.DB.prepare(
                  `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
                   SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
                   ON CONFLICT(r2_key) DO UPDATE SET
                     user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                     bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                     ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                     token = excluded.token,
                     rev = r2_reclaims.rev + 1`
                ).bind(s.staging_r2_key, s.user_id, s.staging_reserved_bytes, stagingReadyAfter, `rc_${randomToken(12)}`, s.upload_id, abortDoneToken)
              );
            } else {
              stmts.push(
                env.DB.prepare(
                  `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${doneGuard}`
                ).bind(s.staging_reserved_bytes, s.user_id, s.upload_id, abortDoneToken)
              );
            }
          }
          await env.DB.batch(stmts);
        }
      }
    } catch (err) {
      console.error('[cron phase 3b error]', err);
    }

    // Phase 4: Process due `r2_reclaims` (strict budget cap: LIMIT 40 so total cron subrequests stay well under 1,000!)
    try {
      const dueReclaims = await env.DB.prepare(
        `SELECT r2_key FROM r2_reclaims WHERE ready_after_ms <= ? ORDER BY ready_after_ms ASC LIMIT 40`
      )
        .bind(now)
        .all<{ r2_key: string }>();

      for (const r of dueReclaims.results ?? []) {
        await processReclaimEntry(env, r.r2_key).catch(() => {});
      }
    } catch (err) {
      console.error('[cron phase 4 error]', err);
    }

    // Phase 4b: 24-hour durable late-write reconciliation sweep for aborted destination keys (`uploads/...` not covered by staging/ lifecycle!)
    try {
      const abortedUnreconciled = await env.DB.prepare(
        `SELECT upload_id, r2_key, updated_at FROM multipart_uploads
         WHERE status = 'aborted' AND r2_reconciled = 0
           AND updated_at < datetime('now', '-30 minutes')
           AND NOT EXISTS (SELECT 1 FROM r2_reclaims WHERE r2_key = multipart_uploads.r2_key)
         ORDER BY updated_at ASC
         LIMIT 20`
      ).all<{ upload_id: string; r2_key: string; updated_at: string }>();

      for (const ab of abortedUnreconciled.results ?? []) {
        const [verRef, subRef] = await Promise.all([
          env.DB.prepare(`SELECT 1 AS ok FROM paper_versions WHERE pdf_r2_key = ? OR src_r2_key = ? LIMIT 1`)
            .bind(ab.r2_key, ab.r2_key)
            .first<{ ok: number }>(),
          env.DB.prepare(`SELECT 1 AS ok FROM submissions WHERE pdf_r2_key = ? OR src_r2_key = ? LIMIT 1`)
            .bind(ab.r2_key, ab.r2_key)
            .first<{ ok: number }>(),
        ]);
        let deletedOk = true;
        if (!verRef && !subRef) {
          try {
            await env.PDF_BUCKET.delete(ab.r2_key);
          } catch {
            deletedOk = false;
          }
        }
        if (deletedOk) {
          // Mark reconciled once 31h have elapsed since creation (guaranteed past max 6h active lifetime + 25h late-write window);
          // otherwise rotate `updated_at` to the back of `ORDER BY updated_at ASC` so young rows NEVER starve newer ones!
          const doneRes = await env.DB.prepare(
            `UPDATE multipart_uploads SET r2_reconciled = 1, updated_at = datetime('now')
             WHERE upload_id = ? AND status = 'aborted' AND created_at < datetime('now', '-31 hours')`
          )
            .bind(ab.upload_id)
            .run();
          if (!doneRes.meta || doneRes.meta.changes === 0) {
            await env.DB.prepare(
              `UPDATE multipart_uploads SET updated_at = datetime('now')
               WHERE upload_id = ? AND status = 'aborted' AND r2_reconciled = 0`
            )
              .bind(ab.upload_id)
              .run()
              .catch(() => {});
          }
        } else {
          // Move failed delete to the back of `ORDER BY updated_at ASC` so failing rows never monopolize the 20-row batch!
          await env.DB.prepare(
            `UPDATE multipart_uploads SET updated_at = datetime('now')
             WHERE upload_id = ? AND status = 'aborted' AND r2_reconciled = 0`
          )
            .bind(ab.upload_id)
            .run()
            .catch(() => {});
        }
      }
    } catch (err) {
      console.error('[cron phase 4b error]', err);
    }

    // Phase 5a: Post-expiry staging/ sweep (LIMIT 25, rotating `updated_at` so young rows never starve the batch!)
    try {
      const expiredStaging = await env.DB.prepare(
        `SELECT upload_id, staging_r2_key, staging_expires_at_ms FROM multipart_uploads
         WHERE staging_r2_key IS NOT NULL
           AND staging_expires_at_ms < ?
           AND status IN ('completed', 'aborted')
           AND NOT EXISTS (SELECT 1 FROM r2_reclaims WHERE r2_key = multipart_uploads.staging_r2_key)
         ORDER BY updated_at ASC
         LIMIT 25`
      )
        .bind(now - 900_000)
        .all<{ upload_id: string; staging_r2_key: string; staging_expires_at_ms: number | null }>();

      for (const s of expiredStaging.results ?? []) {
        let deletedOk = true;
        if (s.staging_r2_key.startsWith('staging/')) {
          try {
            await env.PDF_BUCKET.delete(s.staging_r2_key);
          } catch {
            deletedOk = false;
          }
        }
        if (deletedOk && Number(s.staging_expires_at_ms ?? 0) < now - 86_400_000) {
          await env.DB.prepare(`UPDATE multipart_uploads SET staging_r2_key = NULL, updated_at = datetime('now') WHERE upload_id = ?`)
            .bind(s.upload_id)
            .run();
        } else {
          await env.DB.prepare(`UPDATE multipart_uploads SET updated_at = datetime('now') WHERE upload_id = ?`)
            .bind(s.upload_id)
            .run()
            .catch(() => {});
        }
      }
    } catch (err) {
      console.error('[cron phase 5a error]', err);
    }

    // Phase 5b: Expire abandoned unpublished drafts (> 30 days old, LIMIT 25)
    // SQLite trigger `submissions_ad_reclaim` atomically enqueues deleted keys with unique random tokens!
    try {
      const oldDrafts = await env.DB.prepare(
        `SELECT id, draft_rev FROM submissions
         WHERE status IN ('draft', 'files_uploaded') AND updated_at < datetime('now', '-30 days')
           AND NOT EXISTS (
             SELECT 1 FROM multipart_uploads
             WHERE submission_id = submissions.id AND status IN ('in_progress', 'completing', 'aborting', 'assembled')
           )
         ORDER BY updated_at ASC
         LIMIT 25`
      ).all<{ id: string; draft_rev: number }>();

      for (const d of oldDrafts.results ?? []) {
        await env.DB.prepare(
          `DELETE FROM submissions
           WHERE id = ? AND draft_rev = ? AND status IN ('draft', 'files_uploaded') AND updated_at < datetime('now', '-30 days')
             AND NOT EXISTS (
               SELECT 1 FROM multipart_uploads
               WHERE submission_id = submissions.id AND status IN ('in_progress', 'completing', 'aborting', 'assembled')
             )`
        )
          .bind(d.id, d.draft_rev)
          .run();
      }
    } catch (err) {
      console.error('[cron phase 5b error]', err);
    }

    // Phase 5 (runs LAST so heavy PDF validation subrequests can NEVER starve reclaims or upload recovery!):
    // 5a: Re-dispatch stale broker-managed jobs (> 10m idle) back to INGEST_QUEUE so broker owns DLQ exhaustion!
    if (env.INGEST_QUEUE) {
      try {
        const staleBrokerJobs = await env.DB.prepare(
          `SELECT id, paper_id, payload_json, lease_token FROM ingest_jobs
           WHERE status = 'queued' AND job_type = 'validate_pdf' AND broker_managed = 1
             AND (lease_token IS NULL OR updated_at IS NULL OR updated_at < datetime('now', '-10 minutes'))
             AND COALESCE(updated_at, created_at) < datetime('now', '-10 minutes')
             AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))
           ORDER BY created_at ASC
           LIMIT 5`
        ).all<{ id: string; paper_id: string; payload_json: string; lease_token: string | null }>();
        for (const bj of staleBrokerJobs.results ?? []) {
          let payload: { version?: number; r2Key?: string } = {};
          try {
            payload = JSON.parse(bj.payload_json) as { version?: number; r2Key?: string };
          } catch {
            payload = {};
          }
          // Strictly guard against revoking a lease acquired between SELECT and UPDATE; redispatch ONLY if we won the CAS!
          const claimReset = await env.DB.prepare(
            `UPDATE ingest_jobs SET lease_token = NULL, updated_at = datetime('now')
             WHERE id = ? AND status = 'queued'
               AND COALESCE(lease_token, '') = COALESCE(?, '')
               AND COALESCE(updated_at, created_at) < datetime('now', '-10 minutes')`
          )
            .bind(bj.id, bj.lease_token ?? '')
            .run()
            .catch(() => null);
          if (!claimReset?.meta || claimReset.meta.changes === 0) continue;
          await env.INGEST_QUEUE.send({
            jobId: bj.id,
            jobType: 'validate_pdf',
            paperId: bj.paper_id,
            version: Number(payload.version ?? 1),
            r2Key: payload.r2Key,
          });
        }
      } catch (err) {
        console.error('[cron broker redispatch error]', err);
      }
    }

    // 5b: Direct cron execution ONLY for non-broker-managed jobs (`broker_managed = 0`, LIMIT 1 => <= 513 R2 ops!)
    try {
      const queuedJobs = await env.DB.prepare(
        `SELECT id, paper_id, payload_json FROM ingest_jobs
         WHERE status = 'queued' AND job_type = 'validate_pdf' AND broker_managed = 0
           AND created_at < datetime('now', '-2 minutes')
           AND (next_attempt_at IS NULL OR next_attempt_at <= datetime('now'))
           AND (lease_token IS NULL OR updated_at IS NULL OR updated_at < datetime('now', '-5 minutes'))
         ORDER BY created_at ASC
         LIMIT 1`
      ).all<{ id: string; paper_id: string; payload_json: string }>();

      for (const j of queuedJobs.results ?? []) {
        const leaseToken = `crj_${randomToken(10)}`;
        const claimed = await claimValidationJob(env.DB, j.id, leaseToken);
        if (claimed.status !== 'claimed') continue;
        try {
          const payload = JSON.parse(claimed.job.payloadJson) as { version?: number; r2Key?: string };
          if (payload.r2Key && payload.version) {
            const { res, observedVersionSha, observedParentSha, observedSizeBytes } = await validatePaperVersionInR2(
              env,
              claimed.job.paperId,
              payload.version,
              payload.r2Key
            );
            await applyPdfValidationResult(env.DB, {
              jobId: claimed.job.id,
              leaseToken,
              paperId: claimed.job.paperId,
              version: payload.version,
              r2Key: payload.r2Key,
              observedVersionSha,
              observedParentSha,
              observedSizeBytes,
              res,
              cacheKv: env.CACHE_KV,
            });
          } else {
            await env.DB.prepare(
              `UPDATE ingest_jobs
               SET status = 'failed', attempts = attempts + 1, lease_token = NULL, next_attempt_at = NULL,
                   error = 'Invalid validate_pdf payload', completed_at = datetime('now'), updated_at = datetime('now')
               WHERE id = ? AND status = 'queued' AND lease_token = ?`
            )
              .bind(claimed.job.id, leaseToken)
              .run();
          }
        } catch (err) {
          await releaseValidationJobRetry(env.DB, claimed.job.id, leaseToken, String(err), 60).catch(() => {});
        }
      }
    } catch (err) {
      console.error('[cron validation outbox error]', err);
    }

    // 5c: Durable self-heal for any unpinned valid PDF version (e.g. late in-flight legacy writer during cutover!)
    // Uses partial index `idx_pv_unpinned_valid` with EXACT matching predicate + rotating cursor (zero head-of-line blocking, O(1) 0-row probe!)
    try {
      const cpRow = await env.DB.prepare(`SELECT cursor FROM backfill_checkpoints WHERE key = 'cron_unpinned_cursor'`)
        .first<{ cursor: string }>()
        .catch(() => null);
      const rawCursor = cpRow?.cursor ?? '';
      const sepIdx = rawCursor.indexOf('|');
      const curPaperId = sepIdx > 0 ? rawCursor.slice(0, sepIdx) : '';
      const curVersion = sepIdx > 0 ? Number(rawCursor.slice(sepIdx + 1)) || 0 : 0;

      const unpinnedRows = await env.DB.prepare(
        `SELECT pv.paper_id, pv.version, pv.pdf_r2_key, pv.size_bytes, pv.pdf_sha256,
                p.latest_version, p.pdf_r2_key AS parent_r2_key, p.pdf_sha256 AS parent_sha256
         FROM paper_versions pv INDEXED BY idx_pv_unpinned_valid
         JOIN papers p ON p.id = pv.paper_id
         WHERE pv.validation_status = 'valid'
           AND pv.source_type != 'withdrawn'
           AND pv.pdf_r2_key IS NOT NULL AND pv.pdf_r2_key != ''
           AND TRIM(COALESCE(pv.pdf_etag, '')) = ''
           AND (pv.paper_id > ? OR (pv.paper_id = ? AND pv.version > ?))
         ORDER BY pv.paper_id ASC, pv.version ASC
         LIMIT 2`
      )
        .bind(curPaperId, curPaperId, curVersion)
        .all<{
          paper_id: string;
          version: number;
          pdf_r2_key: string;
          size_bytes: number;
          pdf_sha256: string | null;
          latest_version: number;
          parent_r2_key: string | null;
          parent_sha256: string | null;
        }>();
      const rows = unpinnedRows.results ?? [];
      if (rows.length > 0 || rawCursor !== '') {
        const nextCursor =
          rows.length >= 2 ? `${rows[rows.length - 1].paper_id}|${rows[rows.length - 1].version}` : '';
        await env.DB.prepare(
          `INSERT INTO backfill_checkpoints (key, cursor, completed, updated_at)
           VALUES ('cron_unpinned_cursor', ?, 0, datetime('now'))
           ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor, updated_at = datetime('now')`
        )
          .bind(nextCursor)
          .run()
          .catch(() => {});
      }
      for (const row of rows) {
        const { res, observedVersionSha, observedParentSha, observedSizeBytes } = await validatePaperVersionInR2(
          env,
          row.paper_id,
          row.version,
          row.pdf_r2_key
        );
        if (res.valid && res.etag) {
          const isParentRef = row.version === row.latest_version || (row.parent_r2_key ?? '') === row.pdf_r2_key;
          const stmts: D1PreparedStatement[] = [
            env.DB.prepare(
              `UPDATE paper_versions
               SET pdf_etag = ?,
                   size_bytes = CASE WHEN size_bytes = 0 THEN ? ELSE size_bytes END,
                   pdf_pages = CASE WHEN pdf_pages IS NULL OR pdf_pages = 0 THEN ? ELSE pdf_pages END
               WHERE paper_id = ? AND version = ? AND pdf_r2_key = ?
                 AND validation_status = 'valid' AND TRIM(COALESCE(pdf_etag, '')) = ''
                 AND size_bytes = ? AND COALESCE(pdf_sha256, '') = COALESCE(?, '')
                 AND EXISTS (
                   SELECT 1 FROM papers p
                   WHERE p.id = paper_versions.paper_id
                     AND (
                       (paper_versions.version != p.latest_version AND COALESCE(p.pdf_r2_key, '') != paper_versions.pdf_r2_key)
                       OR COALESCE(p.pdf_sha256, '') = COALESCE(?, '')
                     )
                 )`
            ).bind(
              res.etag,
              res.sizeBytes,
              res.pageCount,
              row.paper_id,
              row.version,
              row.pdf_r2_key,
              observedSizeBytes,
              observedVersionSha,
              observedParentSha
            ),
          ];
          if (isParentRef) {
            stmts.push(
              env.DB.prepare(
                `UPDATE papers
                 SET pdf_size_bytes = CASE WHEN pdf_size_bytes = 0 THEN ? ELSE pdf_size_bytes END,
                     pdf_pages = CASE WHEN pdf_pages IS NULL OR pdf_pages = 0 THEN ? ELSE pdf_pages END
                 WHERE id = ? AND latest_version = ? AND pdf_r2_key = ?
                   AND COALESCE(pdf_sha256, '') = COALESCE(?, '')
                   AND EXISTS (
                     SELECT 1 FROM paper_versions pv
                     WHERE pv.paper_id = papers.id AND pv.version = ? AND pv.pdf_r2_key = ? AND pv.pdf_etag = ?
                   )`
              ).bind(
                res.sizeBytes,
                res.pageCount,
                row.paper_id,
                row.version,
                row.pdf_r2_key,
                observedParentSha,
                row.version,
                row.pdf_r2_key,
                res.etag
              )
            );
          }
          await env.DB.batch(stmts);
        }
      }
    } catch (err) {
      console.error('[cron phase 5c unpinned etag self-heal error]', err);
    }
  },
};
