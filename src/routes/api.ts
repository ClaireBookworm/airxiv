import { matchesLegacyByline } from '../lib/legacy-byline';
import { parseModels, validateModels } from '../lib/models';
import { Hono, type Context } from 'hono';
import type { Env, PaperRow, SessionData, UserRow } from '../types';
import {
  authenticateApiCaller,
  checkRateLimit,
  constantTimeEqual,
  getSession,
  hasIngestAdminAuth,
  normalizeIpKey,
  randomToken,
  readBoundedForm,
  readBoundedJson,
  verifyApiCsrf,
} from '../lib/auth';
import {
  applyPdfValidationResult,
  claimValidationJob,
  getPaperById,
  ingestPaperBatch,
  parseIntParam,
  publishSubmission,
  releaseValidationJobRetry,
  searchPapers,
  validatePaperVersionInR2,
} from '../db/papers';
import {
  immutableUploadKey,
  sha256Hex,
  stagingUploadKey,
  validatePdfInR2,
} from '../lib/storage';
import { validatePdfBuffer } from '../lib/pdf-validate';
import { copyR2ObjectServerSide, createR2PresignedUrl } from '../lib/r2-presign';
import { sendSubmissionReceiptEmail } from '../lib/email';
import {
  escHtml,
  parseAuthors,
  parseCategories,
  sanitizeDoi,
  sanitizeLicenseUri,
  stripXmlControlChars,
  validateAuthorsInput,
} from '../lib/format';
import { ARCHIVE_MAP, ARXIV_GROUPS, CATEGORY_MAP } from '../lib/taxonomy';

export const apiRoutes = new Hono<{ Bindings: Env }>();

const DEFAULT_MAX_PDF_BYTES = 500 * 1024 * 1024; // 500 MB per manuscript
const MAX_MULTIPART_PARTS = 200;
const MAX_DIRECT_BYTES_CAP = 8 * 1024 * 1024; // 8 MiB max direct upload (safe inside 128 MB isolate)
const MAX_SINGLE_PART_BYTES = 10 * 1024 * 1024; // 10 MiB max per multipart part (streamed via FixedLengthStream)
const MAX_ACTIVE_DRAFTS_PER_USER = 25;
const MAX_ACTIVE_UPLOADS_PER_USER = 10;
const MAX_PENDING_RECLAIMS_PER_USER = 20;

interface EditableSubmissionRow {
  ai_models_json: string;
  id: string;
  draft_rev: number;
  pdf_r2_key: string | null;
  pdf_size_bytes: number;
  src_r2_key: string | null;
  src_size_bytes: number;
}

async function releaseUserQuota(env: Env, userId: string, bytes: number): Promise<void> {
  if (bytes <= 0) return;
  await env.DB.prepare(
    `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ?`
  )
    .bind(bytes, userId)
    .run();
}

/**
 * Processes a single durable `r2_reclaims` entry:
 * - Waits until `ready_after_ms` (e.g. presigned PUT expiry) has elapsed
 * - Checks indexed `paper_versions` AND `submissions` references before deleting from R2
 * - Refunds quota ONCE via atomic `DELETE ... RETURNING` ONLY AFTER confirmed R2 deletion!
 */
export async function processReclaimEntry(env: Env, r2Key: string): Promise<boolean> {
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT r2_key, user_id, bytes, ready_after_ms, token, attempts FROM r2_reclaims WHERE r2_key = ?`
  )
    .bind(r2Key)
    .first<{ r2_key: string; user_id: string | null; bytes: number; ready_after_ms: number; token: string; attempts: number }>();
  if (!row) return true;
  if (now < Number(row.ready_after_ms)) return false;

  const [verRef, subRef] = await Promise.all([
    env.DB.prepare(`SELECT 1 AS ok FROM paper_versions WHERE pdf_r2_key = ? OR src_r2_key = ? LIMIT 1`)
      .bind(r2Key, r2Key)
      .first<{ ok: number }>(),
    env.DB.prepare(`SELECT 1 AS ok FROM submissions WHERE pdf_r2_key = ? OR src_r2_key = ? LIMIT 1`)
      .bind(r2Key, r2Key)
      .first<{ ok: number }>(),
  ]);

  if (verRef || subRef) {
    // Still referenced by a published version or active submission: drop ONLY this exact non-reusable obligation token!
    await env.DB.prepare(`DELETE FROM r2_reclaims WHERE r2_key = ? AND token = ?`).bind(r2Key, row.token).run();
    return true;
  }

  // Re-verify the obligation token & due deadline immediately before deleting from R2 so a concurrent
  // deadline extension (which rotates `token`) prevents premature R2 deletion!
  const stillDue = await env.DB.prepare(
    `SELECT 1 AS ok FROM r2_reclaims WHERE r2_key = ? AND token = ? AND ready_after_ms <= ?`
  )
    .bind(r2Key, row.token, Date.now())
    .first<{ ok: number }>();
  if (!stillDue) return false;

  try {
    await env.PDF_BUCKET.delete(r2Key);
  } catch {
    // Exponential backoff on R2 delete failure (1m -> 2m -> 4m -> ... -> 60m) so a failing key never starves cron!
    const nextAttempts = Number(row.attempts ?? 0) + 1;
    const backoffMs = Math.min(3_600_000, 60_000 * (1 << Math.min(6, nextAttempts - 1)));
    await env.DB.prepare(
      `UPDATE r2_reclaims
       SET attempts = ?, ready_after_ms = MAX(ready_after_ms, ?)
       WHERE r2_key = ? AND token = ?`
    )
      .bind(nextAttempts, Date.now() + backoffMs, r2Key, row.token)
      .run()
      .catch(() => {});
    return false;
  }

  // Condition BOTH refund and deletion strictly on the exact non-reusable obligation `token`!
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users
       SET storage_used_bytes = MAX(0, storage_used_bytes - (SELECT bytes FROM r2_reclaims WHERE r2_key = ? AND token = ?))
       WHERE id = (SELECT user_id FROM r2_reclaims WHERE r2_key = ? AND token = ?)
         AND EXISTS (SELECT 1 FROM r2_reclaims WHERE r2_key = ? AND token = ? AND user_id IS NOT NULL AND bytes > 0)`
    ).bind(r2Key, row.token, r2Key, row.token, r2Key, row.token),
    env.DB.prepare(`DELETE FROM r2_reclaims WHERE r2_key = ? AND token = ?`).bind(r2Key, row.token),
  ]);
  return true;
}

async function requireApiAuth(
  c: Context<{ Bindings: Env }>
): Promise<{ ok: true; session: SessionData; viaApiKey: boolean } | { ok: false; response: Response }> {
  const auth = await authenticateApiCaller(c);
  if (!auth) {
    return { ok: false, response: c.json({ error: 'Authentication required (session cookie or Bearer airxiv_... API key)' }, 401) };
  }
  if (!auth.viaApiKey && !verifyApiCsrf(c, auth.session)) {
    return { ok: false, response: c.json({ error: 'Invalid CSRF token or origin' }, 403) };
  }
  return { ok: true, session: auth.session, viaApiKey: auth.viaApiKey };
}

async function getOrCreateEditableSubmission(
  env: Env,
  submissionId: string | undefined,
  userId: string,
  allowAutoCreate: boolean
): Promise<EditableSubmissionRow | null> {
  if (submissionId) {
    return getOwnedEditableSubmission(env, submissionId, userId);
  }
  if (!allowAutoCreate) return null;
  const user = await env.DB.prepare(`SELECT default_category FROM users WHERE id = ?`)
    .bind(userId)
    .first<{ default_category: string }>();
  const id = `sub_${randomToken(10)}`;
  const inserted = await env.DB.prepare(
    `INSERT INTO submissions (id, user_id, status, primary_category)
     SELECT ?, ?, 'draft', ?
     WHERE (SELECT COUNT(*) FROM submissions WHERE user_id = ? AND status IN ('draft', 'files_uploaded')) < ?
     RETURNING id`
  )
    .bind(id, userId, user?.default_category || 'cs.AI', userId, MAX_ACTIVE_DRAFTS_PER_USER)
    .first<{ id: string }>();
  if (!inserted) return null;
  return { id, ai_models_json: '[]', draft_rev: 1, pdf_r2_key: null, pdf_size_bytes: 0, src_r2_key: null, src_size_bytes: 0 };
}

async function getOwnedEditableSubmission(
  env: Env,
  submissionId: string | undefined,
  userId: string
): Promise<EditableSubmissionRow | null> {
  if (!submissionId || submissionId.length > 64) return null;
  return env.DB.prepare(
    `SELECT id, draft_rev, ai_models_json, pdf_r2_key, pdf_size_bytes, src_r2_key, src_size_bytes
     FROM submissions
     WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')`
  )
    .bind(submissionId, userId)
    .first<EditableSubmissionRow>();
}

// Isolate-level in-flight direct-upload memory ceiling (24 MiB of 128 MiB isolate RAM, leaving ample headroom for PDF validation!)
let activeDirectBufferBytes = 0;
const MAX_ISOLATE_DIRECT_BUFFER_BYTES = 24 * 1024 * 1024;

/** Schedule delayed R2 reclaim via INGEST_QUEUE so presign staging cleanup scales linearly with arrivals (cron stays durable backstop). */
async function dispatchDelayedReclaim(env: Env, r2Key: string | null | undefined, readyAfterMs: number): Promise<void> {
  if (!env.INGEST_QUEUE || !r2Key) return;
  const delaySeconds = Math.min(43_200, Math.max(60, Math.ceil((readyAfterMs - Date.now()) / 1000) + 5));
  await env.INGEST_QUEUE.send({ jobType: 'reclaim_r2', r2Key }, { delaySeconds }).catch(() => {});
}

/** Schedule per-upload 1h expiry via INGEST_QUEUE so abandoned upload recovery scales linearly with arrivals (cron stays durable backstop). */
async function dispatchUploadExpiry(env: Env, uploadId: string): Promise<void> {
  if (!env.INGEST_QUEUE || !uploadId) return;
  await env.INGEST_QUEUE.send({ jobType: 'expire_upload', uploadId }, { delaySeconds: 3700 }).catch(() => {});
}

/**
 * Reads a ReadableStream into a single allocation when Content-Length is known (zero 2x concat spike!)
 * or proportionally otherwise, cancelling immediately on overflow.
 */
async function readStreamSingleAlloc(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  knownExactLen?: number
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; overflow: boolean }> {
  if (!stream) return { ok: true, bytes: new Uint8Array(0) };
  const reader = stream.getReader();
  if (knownExactLen && knownExactLen > 0 && knownExactLen <= maxBytes) {
    const out = new Uint8Array(knownExactLen);
    let offset = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (offset + value.byteLength > knownExactLen) {
          await reader.cancel().catch(() => {});
          return { ok: false, overflow: true };
        }
        out.set(value, offset);
        offset += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return { ok: true, bytes: offset === knownExactLen ? out : out.subarray(0, offset) };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, overflow: true };
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return { ok: true, bytes: chunks[0] };
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(ch, offset);
    offset += ch.byteLength;
  }
  return { ok: true, bytes: out };
}

// O(1) Health endpoint (reads precomputed site_counters — ZERO COUNT(*) full scans, no user count leak)
apiRoutes.get('/api/v1/health', async (c) => {
  const start = Date.now();
  const rows = await c.env.DB.prepare(`SELECT name, value FROM site_counters WHERE name IN ('papers', 'ingest_jobs')`)
    .all<{ name: string; value: number }>();
  const map: Record<string, number> = {};
  for (const r of rows.results ?? []) map[r.name] = Number(r.value);

  return c.json({
    ok: true,
    service: 'ai-rxiv',
    runtime: 'cloudflare-workers',
    storage: {
      d1: 'connected',
      r2: 'connected',
      kv: 'connected',
      queues: c.env.INGEST_QUEUE ? 'configured' : 'inline-fallback',
      directR2Presign: Boolean(c.env.R2_ACCESS_KEY_ID && c.env.R2_SECRET_ACCESS_KEY && c.env.R2_ENDPOINT),
      emailProvider: c.env.RESEND_API_KEY ? 'resend' : 'dev-log',
    },
    counts: {
      papers: map.papers ?? 0,
      ingestJobs: map.ingest_jobs ?? 0,
    },
    latencyMs: Date.now() - start,
  });
});

// JSON Search API (IP rate-limited)
apiRoutes.get('/api/v1/search', async (c) => {
  const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
  if (!(await checkRateLimit(c.env.DB, `search_ip:${ip}`, 120, 60))) {
    return c.json({ error: 'Search rate limit exceeded' }, 429);
  }
  const q = c.req.query('q') ?? c.req.query('query') ?? '';
  const field = c.req.query('field') ?? c.req.query('searchtype') ?? 'all';
  const archive = c.req.query('archive') ?? undefined;
  const size = parseIntParam(c.req.query('size'), 25, 1, 200);
  const start = parseIntParam(c.req.query('start'), 0, 0, 10_000);
  const order = c.req.query('order') ?? '-announced_date_first';

  const res = await searchPapers(c.env.DB, {
    query: q,
    searchtype: field,
    archive,
    size,
    start,
    order,
  });

  return c.json({
    total: res.total,
    totalCapped: res.totalCapped,
    start: res.start,
    size: res.size,
    items: res.papers.map((p) => ({
      id: p.id,
      version: p.latest_version,
      title: p.title,
      authors: parseAuthors(p.authors_json),
      ai_models: parseModels(p.ai_models_json),
      source: p.source,
      source_id: p.source_id,
      abstract: p.abstract,
      primaryCategory: p.primary_category,
      categories: parseCategories(p.categories_json),
      submittedAt: p.submitted_at,
      updatedAt: p.updated_at,
      announcedDate: p.announced_date,
      doi: p.doi,
      status: p.status,
      pdfUrl: p.source === 'sciscape' && !p.has_pdf ? null : `/pdf/${p.id}`,
      absUrl: `/abs/${p.id}`,
    })),
  });
});

// JSON Single Paper API
apiRoutes.get('/api/v1/papers/:id{.+}', async (c) => {
  const id = c.req.param('id');
  const found = await getPaperById(c.env, id);
  if (!found) {
    return c.json({ error: 'Paper not found' }, 404);
  }
  const { paper, versions, version } = found;
  return c.json({
    id: paper.id,
    activeVersion: version,
    latestVersion: paper.latest_version,
    status: paper.status,
    withdrawalReason: paper.withdrawal_reason,
    title: paper.title,
    abstract: paper.abstract,
    authors: parseAuthors(paper.authors_json),
    ai_models: parseModels(paper.ai_models_json),
    source: paper.source,
    source_id: paper.source_id,
    primaryCategory: paper.primary_category,
    categories: parseCategories(paper.categories_json),
    comments: paper.comments,
    journalRef: paper.journal_ref,
    reportNo: paper.report_no,
    doi: paper.doi,
    licenseUri: paper.license_uri,
    submittedAt: paper.submitted_at,
    updatedAt: paper.updated_at,
    announcedDate: paper.announced_date,
    pdfSizeBytes: paper.pdf_size_bytes,
    pdfPages: paper.pdf_pages,
    pdfSha256: paper.pdf_sha256,
    versions: versions.map((v) => ({
      version: v.version,
      submittedAt: v.submitted_at,
      sizeBytes: v.size_bytes,
      sourceType: v.source_type,
      validationStatus: v.validation_status,
      comments: v.comments,
    })),
  });
});

// First-Class Agent Publish API: POST /api/v1/papers
// Allows AI agents with Bearer API keys (or authenticated sessions + CSRF) to publish an uploaded submission in 1 JSON call!
apiRoutes.post('/api/v1/papers', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session } = auth;

  if (c.env.REQUIRE_EMAIL_VERIFICATION === 'true' && !session.emailVerified) {
    return c.json({ error: 'Email verification required before publishing' }, 403);
  }

  const allowed = await checkRateLimit(c.env.DB, `publish:${session.userId}`, 60, 60);
  if (!allowed) return c.json({ error: 'Publish rate limit exceeded' }, 429);

  const parsed = await readBoundedJson<{
    submissionId?: string;
    expectedDraftRev?: number;
    expectedPdfKey?: string;
    primaryCategory?: string;
    crossCategories?: string[];
    title?: string;
    authors?: unknown[];
    ai_models?: unknown;
    abstract?: string;
    comments?: string;
    reportNo?: string;
    journalRef?: string;
    doi?: string;
    licenseUri?: string;
    policyAccepted?: boolean;
  }>(c, 131_072);
  if (!parsed.ok) {
    return c.json({ error: parsed.status === 413 ? 'JSON payload too large' : 'Invalid JSON body' }, parsed.status);
  }
  const body = parsed.data;
  const origin = c.env.PUBLIC_ORIGIN || new URL(c.req.url).origin;

  // Idempotent retry check FIRST: if this submissionId was already published by this user, return 200 with canonical ID!
  if (body.submissionId && body.submissionId.length <= 64) {
    const already = await c.env.DB.prepare(
      `SELECT ps.paper_id, ps.version
       FROM published_submissions ps
       JOIN submissions s ON s.id = ps.submission_id
       WHERE ps.submission_id = ? AND s.user_id = ?`
    )
      .bind(body.submissionId, session.userId)
      .first<{ paper_id: string; version: number }>();
    if (already) {
      const ver = Number(already.version);
      return c.json(
        {
          ok: true,
          id: already.paper_id,
          version: ver,
          absUrl: `${origin}/abs/${already.paper_id}v${ver}`,
          pdfUrl: `${origin}/pdf/${already.paper_id}v${ver}`,
        },
        200
      );
    }
  }

  const sub = await getOwnedEditableSubmission(c.env, body.submissionId, session.userId);
  if (!sub) {
    return c.json({ error: 'A valid editable submissionId with an uploaded PDF is required' }, 400);
  }
  if (!sub.pdf_r2_key) {
    return c.json({ error: 'Upload and finalize a valid PDF before calling POST /api/v1/papers' }, 400);
  }
  if (body.expectedDraftRev !== undefined && Number(body.expectedDraftRev) !== Number(sub.draft_rev)) {
    return c.json({ error: 'Submission draft_rev does not match expectedDraftRev' }, 409);
  }
  if (body.expectedPdfKey !== undefined && body.expectedPdfKey !== sub.pdf_r2_key) {
    return c.json({ error: 'Submission pdf_r2_key does not match expectedPdfKey' }, 409);
  }
  if (body.policyAccepted !== true) {
    return c.json({ error: 'policyAccepted: true is required to certify authorship and distribution license' }, 400);
  }

  const primaryCategory = String(body.primaryCategory ?? 'cs.AI').trim().slice(0, 32);
  const crossCategories = Array.isArray(body.crossCategories)
    ? body.crossCategories.map((x) => String(x).trim()).filter(Boolean).slice(0, 10)
    : [];
  if (!CATEGORY_MAP.has(primaryCategory) || crossCategories.some((cat) => !CATEGORY_MAP.has(cat))) {
    return c.json({ error: 'Invalid primaryCategory or crossCategories taxonomy code' }, 400);
  }

  const rawTitle = typeof body.title === 'string' ? stripXmlControlChars(body.title).trim() : '';
  const rawAbstract = typeof body.abstract === 'string' ? stripXmlControlChars(body.abstract).trim() : '';
  if (rawTitle.length > 500) {
    return c.json({ error: 'title exceeds maximum length of 500 characters' }, 400);
  }
  if (rawAbstract.length > 10_000) {
    return c.json({ error: 'abstract exceeds maximum length of 10,000 characters' }, 400);
  }
  const title = rawTitle;
  const abstract = rawAbstract;
  const authorsCheck = validateAuthorsInput(body.authors);
  if (!authorsCheck.ok) {
    return c.json({ error: authorsCheck.error }, 400);
  }
  const authors = authorsCheck.authors;
  const models = validateModels(body.ai_models);
  if (!models.ok) return c.json({ error: models.error }, 400);

  if (!title || !abstract || authors.length === 0) {
    return c.json({ error: 'title, abstract, and non-empty authors array are required' }, 400);
  }

  const comments = typeof body.comments === 'string' ? stripXmlControlChars(body.comments).trim().slice(0, 500) : '';
  const reportNo = typeof body.reportNo === 'string' ? stripXmlControlChars(body.reportNo).trim().slice(0, 200) : '';
  const journalRef = typeof body.journalRef === 'string' ? stripXmlControlChars(body.journalRef).trim().slice(0, 300) : '';
  const doi = sanitizeDoi(body.doi);
  const licenseUri = sanitizeLicenseUri(body.licenseUri);

  const user = (await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(session.userId).first<UserRow>())!;
  // Atomically apply approved metadata + claim exact observed draft_rev (and optional expectedPdfKey) in ONE statement!
  let pubResult: { paperId: string; version: number; pdfKey: string; jobId: string };
  try {
    pubResult = await publishSubmission(c.env, sub.id, user, {
      expectedDraftRev: body.expectedDraftRev !== undefined ? Number(body.expectedDraftRev) : Number(sub.draft_rev),
      expectedPdfKey: body.expectedPdfKey ?? sub.pdf_r2_key,
      primaryCategory,
      crossCategoriesJson: JSON.stringify(crossCategories),
      title,
      authorsJson: JSON.stringify(authors),
      aiModelsJson: body.ai_models === undefined ? sub.ai_models_json : JSON.stringify(models.models),
      abstract,
      comments,
      reportNo,
      journalRef,
      doi,
      licenseUri,
    });
  } catch (err) {
    const typedErr = err as Error & { status?: number; retryable?: boolean };
    const status = typedErr.status;
    if (status === 400 || status === 409 || status === 422 || status === 503) {
      if (status === 503) c.header('Retry-After', '2');
      return c.json({ error: typedErr.message, ...(typedErr.retryable ? { retryable: true } : {}) }, status);
    }
    throw err;
  }
  const { paperId, version, pdfKey, jobId } = pubResult;

  const bgPromise = (async () => {
    if (jobId && pdfKey) {
      let queued = false;
      if (c.env.INGEST_QUEUE) {
        try {
          await c.env.INGEST_QUEUE.send({ jobId, jobType: 'validate_pdf', paperId, version, r2Key: pdfKey });
          queued = true;
        } catch {
          queued = false;
        }
      }
      if (!queued) {
        const leaseToken = `inl_${randomToken(10)}`;
        const claimedJob = await claimValidationJob(c.env.DB, jobId, leaseToken);
        if (claimedJob.status === 'claimed') {
          try {
            const { res, observedVersionSha, observedParentSha, observedSizeBytes } = await validatePaperVersionInR2(
              c.env,
              paperId,
              version,
              pdfKey
            );
            await applyPdfValidationResult(c.env.DB, {
              jobId,
              leaseToken,
              paperId,
              version,
              r2Key: pdfKey,
              observedVersionSha,
              observedParentSha,
              observedSizeBytes,
              res,
              cacheKv: c.env.CACHE_KV,
            });
          } catch (err) {
            await releaseValidationJobRetry(c.env.DB, jobId, leaseToken, String(err), 60).catch(() => {});
          }
        }
      }
    }
    // Send submission receipts ONLY to verified addresses (prevents Resend relay abuse to unverified addresses!)
    if (user.email_verified === 1) {
      await sendSubmissionReceiptEmail(c.env, {
        to: user.email,
        username: user.username,
        origin,
        paperId,
        version,
        callerIp: c.req.header('cf-connecting-ip') ?? 'local',
      }).catch(() => {});
    }
  })().catch(() => {});

  try {
    c.executionCtx.waitUntil(bgPromise);
  } catch {
    await bgPromise;
  }

  return c.json(
    {
      ok: true,
      id: paperId,
      version,
      absUrl: `${origin}/abs/${paperId}v${version}`,
      pdfUrl: `${origin}/pdf/${paperId}v${version}`,
    },
    201
  );
});

// Delete an unsubmitted draft submission (owner-only, rejects if any upload is active/completing or draft is publishing)
apiRoutes.delete('/api/v1/submissions/:id', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session } = auth;

  const subId = c.req.param('id').trim();
  if (!subId || subId.length > 64) {
    return c.json({ error: 'Invalid submission id' }, 400);
  }

  const existing = await c.env.DB.prepare(
    `SELECT id, status, pdf_r2_key, src_r2_key FROM submissions WHERE id = ? AND user_id = ?`
  )
    .bind(subId, session.userId)
    .first<{ id: string; status: string; pdf_r2_key: string | null; src_r2_key: string | null }>();

  if (!existing) {
    return c.json({ error: 'Draft submission not found' }, 404);
  }
  if (existing.status !== 'draft' && existing.status !== 'files_uploaded') {
    return c.json({ error: `Submission cannot be deleted while status is ${existing.status}` }, 409);
  }

  // Atomically delete ONLY when still unsubmitted AND zero active uploads reference this draft;
  // SQLite trigger `submissions_ad_reclaim` atomically enqueues any attached pdf_r2_key/src_r2_key into `r2_reclaims`!
  const delRes = await c.env.DB.prepare(
    `DELETE FROM submissions
     WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')
       AND NOT EXISTS (
         SELECT 1 FROM multipart_uploads
         WHERE submission_id = submissions.id AND status IN ('in_progress', 'completing', 'aborting', 'assembled')
           AND (base_draft_rev IS NULL OR base_draft_rev = submissions.draft_rev)
       )`
  )
    .bind(subId, session.userId)
    .run();

  if (!delRes.meta || delRes.meta.changes === 0) {
    return c.json({ error: 'Submission has an active upload in progress or was modified concurrently' }, 409);
  }

  if (existing.pdf_r2_key) {
    await processReclaimEntry(c.env, existing.pdf_r2_key).catch(() => {});
  }
  if (existing.src_r2_key) {
    await processReclaimEntry(c.env, existing.src_r2_key).catch(() => {});
  }

  return c.json({ ok: true, deleted: subId });
});

// Direct-to-R2 SigV4 Presigned Upload URL (isolated `staging/` key + signed Content-Length + durable quota reservation)
apiRoutes.post('/api/v1/uploads/presign', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session, viaApiKey } = auth;

  const allowed = await checkRateLimit(c.env.DB, `upload:${session.userId}`, 60, 60);
  if (!allowed) return c.json({ error: 'Upload rate limit exceeded' }, 429);

  if (!c.env.R2_ACCESS_KEY_ID || !c.env.R2_SECRET_ACCESS_KEY || !c.env.R2_ENDPOINT) {
    return c.json({ error: 'Direct R2 presign not configured; use /api/v1/uploads/init multipart flow' }, 501);
  }

  const parsed = await readBoundedJson<{
    submissionId?: string;
    expectedDraftRev?: number;
    filename?: string;
    contentType?: string;
    expectedSize?: number;
    fileKind?: 'pdf' | 'src';
  }>(c, 16_384);
  if (!parsed.ok) {
    return c.json({ error: parsed.status === 413 ? 'Payload too large' : 'Invalid JSON' }, parsed.status);
  }
  const body = parsed.data;

  const expectedSize = Number(body.expectedSize ?? 0);
  const maxPdfBytes = Number(c.env.MAX_SUBMISSION_PDF_BYTES || DEFAULT_MAX_PDF_BYTES);
  if (!Number.isFinite(expectedSize) || !Number.isInteger(expectedSize) || expectedSize <= 0 || expectedSize > maxPdfBytes) {
    return c.json({ error: `Invalid file size (must be 1..${maxPdfBytes} bytes)` }, 400);
  }

  const sub = await getOrCreateEditableSubmission(c.env, body.submissionId, session.userId, viaApiKey);
  if (!sub) {
    return c.json({ error: 'A valid editable submissionId owned by your account is required (or draft limit reached)' }, 400);
  }
  if (body.expectedDraftRev !== undefined && body.expectedDraftRev !== null) {
    const reqRev = Number(body.expectedDraftRev);
    if (!Number.isInteger(reqRev) || reqRev !== Number(sub.draft_rev)) {
      return c.json({ error: 'Draft was modified in another tab; please refresh before uploading' }, 409);
    }
  }

  const fileKind = body.fileKind === 'src' ? 'src' : 'pdf';
  const filename = (body.filename ?? 'paper.pdf').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  // STRICTLY ignore client-supplied contentType (prevents stored XSS on R2 CDN domains!)
  const contentType = fileKind === 'pdf' ? 'application/pdf' : 'application/gzip';
  const uploadId = `ps_${randomToken(12)}`;
  const stagingKey = stagingUploadKey(uploadId, fileKind);
  const finalKey = immutableUploadKey(`fin_${uploadId}`, fileKind);
  const expiresSec = 600;
  const stagingExpiresAtMs = Date.now() + expiresSec * 1000;
  // Reserve independently for BOTH the promoted object AND the live staging PUT capability until expiry + 5m settlement grace!
  const totalReserveBytes = expectedSize * 2;
  const baseDraftRev = Number(sub.draft_rev);
  const baseR2Key = fileKind === 'pdf' ? sub.pdf_r2_key : sub.src_r2_key;

  // Sign URL first (pure CPU, no I/O) then atomically enforce active-upload cap + reserve quota in ONE D1 transaction!
  const presigned = await createR2PresignedUrl(
    {
      endpoint: c.env.R2_ENDPOINT,
      bucket: c.env.R2_BUCKET_NAME || 'ai-rxiv-pdfs',
      accessKeyId: c.env.R2_ACCESS_KEY_ID,
      secretAccessKey: c.env.R2_SECRET_ACCESS_KEY,
    },
    {
      method: 'PUT',
      key: stagingKey,
      contentType,
      contentLength: expectedSize,
      expiresInSeconds: expiresSec,
    }
  );

  const reserveRes = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO multipart_uploads (
         upload_id, upload_protocol, r2_key, staging_r2_key, staging_expires_at_ms,
         user_id, submission_id, base_draft_rev, base_r2_key, file_kind, filename, content_type,
         expected_size, reserved_bytes, staging_reserved_bytes, status
       )
       SELECT ?, 'presign', ?, ?, ?, id, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress'
       FROM users
       WHERE id = ? AND storage_used_bytes + ? <= storage_quota_bytes
         AND EXISTS (SELECT 1 FROM submissions WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded') AND draft_rev = ?)
         AND (SELECT COUNT(*) FROM multipart_uploads WHERE user_id = ? AND status IN ('in_progress', 'completing', 'aborting', 'assembled')) < ?
         AND (SELECT COUNT(*) FROM r2_reclaims WHERE user_id = ? AND ready_after_ms <= ?) < ?`
    ).bind(
      uploadId,
      finalKey,
      stagingKey,
      stagingExpiresAtMs,
      sub.id,
      baseDraftRev,
      baseR2Key,
      fileKind,
      filename,
      contentType,
      expectedSize,
      expectedSize,
      expectedSize,
      session.userId,
      totalReserveBytes,
      sub.id,
      session.userId,
      baseDraftRev,
      session.userId,
      MAX_ACTIVE_UPLOADS_PER_USER,
      session.userId,
      Date.now(),
      MAX_PENDING_RECLAIMS_PER_USER
    ),
    c.env.DB.prepare(
      `UPDATE users
       SET storage_used_bytes = storage_used_bytes + ?
       WHERE id = ? AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ?)`
    ).bind(totalReserveBytes, session.userId, uploadId),
    c.env.DB.prepare(
      `UPDATE submissions
       SET updated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')
         AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ?)`
    ).bind(sub.id, session.userId, uploadId),
  ]);

  if (!reserveRes[0]?.meta || reserveRes[0].meta.changes === 0) {
    return c.json({ error: 'Storage quota exceeded or too many active uploads in progress (max 10)' }, 413);
  }
  await dispatchUploadExpiry(c.env, uploadId);

  return c.json({
    ok: true,
    uploadId,
    submissionId: sub.id,
    r2Key: stagingKey,
    presignedUrl: presigned.url,
    method: presigned.method,
    headers: presigned.headers,
    expiresAt: presigned.expiresAt,
  });
});

// Complete Direct Presigned Upload -> Atomic claim_token -> Zero-RAM CopyObject -> Verify dest -> CAS Attach -> Independent Staging Reclaim!
apiRoutes.post('/api/v1/uploads/presign/complete', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session } = auth;

  const parsed = await readBoundedJson<{ uploadId?: string }>(c, 16_384);
  if (!parsed.ok) {
    return c.json({ error: parsed.status === 413 ? 'Payload too large' : 'Invalid JSON' }, parsed.status);
  }
  const body = parsed.data;
  if (!body.uploadId || !body.uploadId.startsWith('ps_')) {
    return c.json({ error: 'Invalid presigned uploadId' }, 400);
  }
  const uploadId = body.uploadId;
  const claimToken = `ct_${randomToken(12)}`;

  // Atomic state claim with unique generation token: allow normal first completion (`in_progress`),
  // resuming after a transient error (`assembled`), OR recovering a stale `completing` (> 2m old)!
  const claimed = await c.env.DB.prepare(
    `UPDATE multipart_uploads
     SET status = 'completing', claim_token = ?, updated_at = datetime('now')
     WHERE upload_id = ? AND user_id = ? AND upload_protocol = 'presign'
       AND (
         status IN ('in_progress', 'assembled')
         OR (status = 'completing' AND updated_at < datetime('now', '-2 minutes'))
       )
     RETURNING r2_key, staging_r2_key, staging_expires_at_ms, submission_id, base_draft_rev, base_r2_key, file_kind, filename, expected_size, reserved_bytes, staging_reserved_bytes, assembled_etag, uploaded_bytes`
  )
    .bind(claimToken, uploadId, session.userId)
    .first<{
      r2_key: string;
      staging_r2_key: string | null;
      staging_expires_at_ms: number | null;
      submission_id: string | null;
      base_draft_rev: number | null;
      base_r2_key: string | null;
      file_kind: string;
      filename: string;
      expected_size: number;
      reserved_bytes: number;
      staging_reserved_bytes: number;
      assembled_etag: string | null;
      uploaded_bytes: number;
    }>();

  if (!claimed) {
    const existing = await c.env.DB.prepare(
      `SELECT r2_key, submission_id, status, uploaded_bytes, base_draft_rev FROM multipart_uploads
       WHERE upload_id = ? AND user_id = ? AND upload_protocol = 'presign'`
    )
      .bind(uploadId, session.userId)
      .first<{ r2_key: string; submission_id: string | null; status: string; uploaded_bytes: number; base_draft_rev: number | null }>();
    if (existing?.status === 'completed') {
      const committedRev = existing.base_draft_rev !== null && existing.base_draft_rev !== undefined
        ? Number(existing.base_draft_rev) + 1
        : undefined;
      return c.json({ ok: true, draftRev: committedRev, submissionId: existing.submission_id, r2Key: existing.r2_key, sizeBytes: existing.uploaded_bytes });
    }
    if (existing?.status === 'completing') {
      c.header('Retry-After', '2');
      return c.json({ error: 'Presigned upload finalization already in progress; please retry shortly', retryable: true }, 409);
    }
    return c.json({ error: 'Presigned upload not found or already in progress' }, 404);
  }

  // Reference-checked durable abort with 15-minute settlement grace on staging PUT capability
  // and destination settlement grace whenever `ambiguousDestWrite` OR durable `assembled_etag === 'pending'`!
  let destWriteAttempted = claimed.assembled_etag === 'pending';
  const abortClaim = async (
    errMsg: string,
    statusCode: 400 | 404 | 409 | 412 | 413 | 422 | 500,
    ambiguousDestWrite = false
  ) => {
    const readyAfter = Number(claimed.staging_expires_at_ms ?? Date.now() + 600_000) + 900_000;
    const hasPendingDest = ambiguousDestWrite || claimed.assembled_etag === 'pending';
    const destReadyAfter = hasPendingDest ? Date.now() + 900_000 : 0;
    const claimActiveGuard = `EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'aborted' AND claim_token = ?)`;
    const destReclaimToken = `rc_${randomToken(12)}`;
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE multipart_uploads SET status = 'aborted', reserved_bytes = 0, staging_reserved_bytes = 0, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
      ).bind(uploadId, claimToken),
      c.env.DB.prepare(
        `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
         SELECT ?, ?, ?, ?, ? WHERE ${claimActiveGuard}
         ON CONFLICT(r2_key) DO UPDATE SET
           user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
           bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
           ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
           token = excluded.token,
           rev = r2_reclaims.rev + 1`
      ).bind(claimed.r2_key, session.userId, claimed.reserved_bytes, destReadyAfter, destReclaimToken, uploadId, claimToken),
    ];
    if (claimed.staging_r2_key) {
      const stagingReclaimToken = `rc_${randomToken(12)}`;
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
           SELECT ?, ?, ?, ?, ? WHERE ${claimActiveGuard}
           ON CONFLICT(r2_key) DO UPDATE SET
             user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
             bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
             ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
             token = excluded.token,
             rev = r2_reclaims.rev + 1`
        ).bind(claimed.staging_r2_key, session.userId, claimed.staging_reserved_bytes, readyAfter, stagingReclaimToken, uploadId, claimToken)
      );
    } else if (claimed.staging_reserved_bytes > 0) {
      stmts.push(
        c.env.DB.prepare(
          `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${claimActiveGuard}`
        ).bind(claimed.staging_reserved_bytes, session.userId, uploadId, claimToken)
      );
    }
    // Guard EVERY reclaim & immediate delete strictly on THIS request actually owning & aborting the claim!
    // If a newer takeover request won ownership, `abortBatchRes[0].meta.changes === 0` so this stale caller
    // NEVER deletes the winning request's promoted destination object!
    const abortBatchRes = await c.env.DB.batch(stmts);
    const didAbortClaim = Boolean(abortBatchRes[0]?.meta && abortBatchRes[0].meta.changes > 0);
    if (didAbortClaim) {
      if (!hasPendingDest) {
        await processReclaimEntry(c.env, claimed.r2_key).catch(() => {});
      }
      if (claimed.staging_r2_key) {
        if (Date.now() >= readyAfter) {
          await processReclaimEntry(c.env, claimed.staging_r2_key).catch(() => {});
        } else {
          await dispatchDelayedReclaim(c.env, claimed.staging_r2_key, readyAfter);
        }
      }
    }
    return c.json({ error: errMsg }, statusCode);
  };

  let destCopied = Boolean(claimed.assembled_etag && claimed.assembled_etag !== 'pending');
  let destSize = destCopied ? Number(claimed.uploaded_bytes || claimed.expected_size) : 0;
  let destEtag = destCopied ? (claimed.assembled_etag ?? '') : '';

  const preserveForRetry = async (errMsg: string) => {
    // Store 'pending' sentinel whenever a copy may have been attempted without an observed ETag so abort/expiry
    // keeps destination reserved_bytes on its own r2_reclaims row instead of refunding on staging delete!
    const etagMarker = destEtag || (destWriteAttempted ? 'pending' : '');
    await c.env.DB.prepare(
      `UPDATE multipart_uploads
       SET status = 'assembled',
           claim_token = NULL,
           assembled_etag = COALESCE(NULLIF(?, ''), assembled_etag),
           uploaded_bytes = CASE WHEN ? > 0 THEN ? ELSE uploaded_bytes END,
           updated_at = datetime('now')
       WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
    )
      .bind(etagMarker, destSize, destSize, uploadId, claimToken)
      .run()
      .catch(() => {});
    c.header('Retry-After', '2');
    return c.json({ error: errMsg, retryable: true }, 503);
  };

  try {
    if (!claimed.staging_r2_key) {
      return abortClaim('Staging key missing', 404);
    }

    if (!destCopied) {
      // Check whether a prior interrupted `completing` attempt ALREADY promoted the immutable destination key!
      const existingDest = await c.env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
      if (existingDest === undefined) {
        return preserveForRetry('Transient storage check error; please retry /presign/complete');
      }
      if (existingDest && existingDest.size === claimed.expected_size) {
        destCopied = true;
        destSize = existingDest.size;
        destEtag = existingDest.httpEtag;
      }
    }

    if (!destCopied) {
      let head: R2Object | null;
      try {
        head = await c.env.PDF_BUCKET.head(claimed.staging_r2_key);
      } catch {
        return preserveForRetry('Transient R2 staging check error; please retry /presign/complete');
      }
      if (!head) {
        return abortClaim('Uploaded object not found in R2 staging', 404);
      }

      const maxPdfBytes = Number(c.env.MAX_SUBMISSION_PDF_BYTES || DEFAULT_MAX_PDF_BYTES);
      if (head.size > maxPdfBytes || head.size !== claimed.expected_size) {
        return abortClaim('Uploaded object size does not match declared expectedSize or exceeds limit', 400);
      }

      const contentType = claimed.file_kind === 'pdf' ? 'application/pdf' : 'application/gzip';
      destWriteAttempted = true;
      // Durably record `'pending'` marker BEFORE issuing CopyObject/PUT so any crash/later abort keeps destination settlement grace!
      const pendingMark = await c.env.DB.prepare(
        `UPDATE multipart_uploads SET assembled_etag = COALESCE(NULLIF(assembled_etag, ''), 'pending'), updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
      )
        .bind(uploadId, claimToken)
        .run();
      if (!pendingMark.meta || pendingMark.meta.changes === 0) {
        return c.json({ error: 'Upload claim expired before promotion; please retry', retryable: true }, 409);
      }

      if (c.env.R2_ACCESS_KEY_ID && c.env.R2_SECRET_ACCESS_KEY && c.env.R2_ENDPOINT) {
        let copyRes: Awaited<ReturnType<typeof copyR2ObjectServerSide>>;
        try {
          copyRes = await copyR2ObjectServerSide(
            {
              endpoint: c.env.R2_ENDPOINT,
              bucket: c.env.R2_BUCKET_NAME || 'ai-rxiv-pdfs',
              accessKeyId: c.env.R2_ACCESS_KEY_ID,
              secretAccessKey: c.env.R2_SECRET_ACCESS_KEY,
            },
            {
              sourceKey: claimed.staging_r2_key,
              destKey: claimed.r2_key,
              ifMatchEtag: head.httpEtag,
              contentType,
            }
          );
        } catch {
          return preserveForRetry('Transient network error during R2 CopyObject; please retry /presign/complete');
        }
        if (!copyRes.ok) {
          if (copyRes.status === 412) {
            // 412 can mean destination already exists (write-once cf-copy-destination-if-none-match: *) OR staging ETag changed!
            const racedDest = await c.env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
            if (racedDest && racedDest.size === claimed.expected_size) {
              destCopied = true;
              destSize = racedDest.size;
              destEtag = racedDest.httpEtag;
            } else if (racedDest === undefined) {
              return preserveForRetry('Transient R2 verification error after precondition check; please retry /presign/complete');
            } else {
              return abortClaim('Staging object was modified concurrently during promotion', 412, false);
            }
          } else if (copyRes.status === 200 || copyRes.status === 429 || copyRes.status >= 500) {
            // HTTP 200 with truncated/embedded error OR 429/5xx: outcome may be committed or transient -> preserve & retry!
            return preserveForRetry(`Ambiguous or transient R2 CopyObject response (HTTP ${copyRes.status}); please retry /presign/complete`);
          } else {
            return abortClaim(`Server-side R2 CopyObject failed (HTTP ${copyRes.status})`, 400, true);
          }
        } else {
          // CopyObject already succeeded with ETag — record promotion immediately so a transient follow-up HEAD never destroys it!
          destCopied = true;
          destSize = claimed.expected_size;
          destEtag = copyRes.etag ?? '';
        }
      } else {
        // Pin fallback read strictly to the observed HEAD ETag AND guard destination with etagDoesNotMatch: '*'!
        const stagingObj = await c.env.PDF_BUCKET.get(claimed.staging_r2_key, {
          onlyIf: { etagMatches: head.etag },
        });
        if (!stagingObj || !('body' in stagingObj) || !stagingObj.body || stagingObj.size !== claimed.expected_size) {
          return abortClaim('Uploaded object missing or modified during promotion', 412, false);
        }
        const putRes = await c.env.PDF_BUCKET.put(claimed.r2_key, stagingObj.body, {
          onlyIf: new Headers({ 'If-None-Match': '*' }),
          httpMetadata: { contentType },
          customMetadata: { userId: session.userId, submissionId: claimed.submission_id ?? '', filename: claimed.filename },
        });
        if (!putRes) {
          // Destination already created (e.g. prior attempt succeeded after lease timeout): reconcile strictly against HEAD!
          let destHead: R2Object | null;
          try {
            destHead = await c.env.PDF_BUCKET.head(claimed.r2_key);
          } catch {
            return preserveForRetry('Transient storage verification error after conditional fallback put; please retry /presign/complete');
          }
          if (!destHead || destHead.size !== claimed.expected_size) {
            return abortClaim('Destination already exists with mismatched size during promotion', 409, true);
          }
          destCopied = true;
          destSize = destHead.size;
          destEtag = destHead.httpEtag;
        } else {
          destCopied = true;
          destSize = putRes.size ?? claimed.expected_size;
          destEtag = putRes.httpEtag ?? '';
        }
      }

      if (!destEtag) {
        let destHead: R2Object | null;
        try {
          destHead = await c.env.PDF_BUCKET.head(claimed.r2_key);
        } catch {
          return preserveForRetry('Transient storage verification error after promotion; please retry /presign/complete');
        }
        if (!destHead || destHead.size !== claimed.expected_size) {
          return abortClaim('Promoted destination object missing or size mismatch', 400, true);
        }
        destSize = destHead.size;
        destEtag = destHead.httpEtag;
      }
      await c.env.DB.prepare(
        `UPDATE multipart_uploads SET assembled_etag = ?, uploaded_bytes = ?, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
      )
        .bind(destEtag, destSize, uploadId, claimToken)
        .run()
        .catch(() => {});
    }

    let pageCount = 0;
    let validatedEtag = destEtag;
    if (claimed.file_kind === 'pdf') {
      // Authenticated quota-limited single-upload completion with shared isolate validation admission control!
      const validation = await validatePdfInR2(c.env.PDF_BUCKET, claimed.r2_key, {
        maxReads: 512,
        maxTreeNodes: 16_384,
        maxXrefRows: 262_144,
        maxInflateTotal: 16_777_216,
        isolatePooled: true,
      });
      if (!validation.valid) {
        // Transient storage/pool failure: preserve promoted 500 MiB object in `assembled` and return 503 for retry!
        if (validation.retryable || (validation.inconclusive && !validation.etag)) {
          return preserveForRetry(validation.error || 'Transient validation error; please retry /presign/complete');
        }
        return abortClaim(
          validation.error || 'Invalid PDF file',
          validation.inconclusive ? 422 : 400,
          false
        );
      }
      pageCount = validation.pageCount;
      if (validation.etag) validatedEtag = validation.etag;
    }

    const sub = await getOwnedEditableSubmission(c.env, claimed.submission_id ?? undefined, session.userId);
    if (!sub) {
      return abortClaim('Submission is no longer editable', 409);
    }
    if (claimed.base_draft_rev === null || claimed.base_draft_rev === undefined) {
      return abortClaim('Upload predates draft-revision pinning; please start a fresh upload', 409);
    }
    const colPrefix = claimed.file_kind === 'pdf' ? 'pdf' : 'src';
    const expectedBaseRev = Number(claimed.base_draft_rev);
    const expectedBaseKey = claimed.base_r2_key;
    if (Number(sub.draft_rev) !== expectedBaseRev || (claimed.file_kind === 'pdf' ? sub.pdf_r2_key : sub.src_r2_key) !== expectedBaseKey) {
      return abortClaim('Submission was modified by a newer upload since this upload started; please retry', 409);
    }
    const prevKey = expectedBaseKey;
    const prevSize = claimed.file_kind === 'pdf' ? sub.pdf_size_bytes : sub.src_size_bytes;
    const nextRev = expectedBaseRev + 1;
    // +15 minute settlement grace past presign expiry so any in-flight PUT finishes before staging delete & refund!
    const readyAfter = Number(claimed.staging_expires_at_ms ?? Date.now() + 600_000) + 900_000;

    // Require BOTH exact initiated base_draft_rev/base_r2_key AND our exclusive claim_token winning the commit!
    // Conditioning statements 3 & 4 on `completedGuard` (`status='completed' AND claim_token=?`) makes it
    // IMPOSSIBLE for a stale losing takeover request to re-enqueue `prevKey` and double-refund storage!
    const attachGuard = `EXISTS (SELECT 1 FROM submissions WHERE id = ? AND draft_rev = ? AND ${colPrefix}_r2_key = ?)`;
    const completedGuard = `${attachGuard} AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'completed' AND claim_token = ?)`;
    const batchStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE submissions
         SET ${colPrefix}_r2_key = ?, ${colPrefix}_filename = ?, ${colPrefix}_size_bytes = ?,
             ${claimed.file_kind === 'pdf' ? 'pdf_sha256 = NULL, pdf_etag = ?, pdf_pages = ?,' : ''}
             draft_rev = ?, status = 'files_uploaded', updated_at = datetime('now')
         WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')
           AND draft_rev = ? AND COALESCE(${colPrefix}_r2_key, '') = COALESCE(?, '')
           AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'completing' AND claim_token = ?)`
      ).bind(
        ...(claimed.file_kind === 'pdf'
          ? [claimed.r2_key, claimed.filename, destSize, validatedEtag, pageCount, nextRev, sub.id, session.userId, expectedBaseRev, prevKey ?? '', uploadId, claimToken]
          : [claimed.r2_key, claimed.filename, destSize, nextRev, sub.id, session.userId, expectedBaseRev, prevKey ?? '', uploadId, claimToken])
      ),
      c.env.DB.prepare(
        `UPDATE multipart_uploads
         SET status = 'completed', uploaded_bytes = ?, reserved_bytes = 0, staging_reserved_bytes = 0, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ? AND ${attachGuard}`
      ).bind(destSize, uploadId, claimToken, sub.id, nextRev, claimed.r2_key),
      // Keep staging capability accounted for independently in r2_reclaims until PUT URL expires & delete confirms!
      c.env.DB.prepare(
        `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
         SELECT ?, ?, ?, ?, ? WHERE ${completedGuard}
         ON CONFLICT(r2_key) DO UPDATE SET
           user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
           bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
           ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
           token = excluded.token,
           rev = r2_reclaims.rev + 1`
      ).bind(claimed.staging_r2_key, session.userId, claimed.staging_reserved_bytes, readyAfter, `rc_${randomToken(12)}`, sub.id, nextRev, claimed.r2_key, uploadId, claimToken),
    ];
    if (prevKey && prevKey !== claimed.r2_key) {
      batchStmts.push(
        c.env.DB.prepare(
          `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
           SELECT ?, ?, ?, 0, ? WHERE ${completedGuard}
           ON CONFLICT(r2_key) DO UPDATE SET
             user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
             bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
             ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
             token = excluded.token,
             rev = r2_reclaims.rev + 1`
        ).bind(prevKey, session.userId, Math.max(0, Number(prevSize ?? 0)), `rc_${randomToken(12)}`, sub.id, nextRev, claimed.r2_key, uploadId, claimToken)
      );
    }

    const batchRes = await c.env.DB.batch(batchStmts);
    if (!batchRes[0]?.meta || batchRes[0].meta.changes === 0) {
      return abortClaim('Submission was modified or published concurrently; please retry upload', 409);
    }

    await c.env.PDF_BUCKET.delete(claimed.staging_r2_key).catch(() => {});
    await dispatchDelayedReclaim(c.env, claimed.staging_r2_key, readyAfter);
    if (prevKey && prevKey !== claimed.r2_key) {
      await processReclaimEntry(c.env, prevKey).catch(() => {});
    }

    return c.json({ ok: true, submissionId: sub.id, draftRev: nextRev, r2Key: claimed.r2_key, sizeBytes: destSize, pageCount });
  } catch (err) {
    console.error('[presign/complete error]', uploadId, err);
    // Re-read durable upload state before aborting (an ambiguous batch error may have actually committed!)
    const cur = await c.env.DB.prepare(
      `SELECT r2_key, submission_id, status, uploaded_bytes, base_draft_rev FROM multipart_uploads WHERE upload_id = ?`
    )
      .bind(uploadId)
      .first<{ r2_key: string; submission_id: string | null; status: string; uploaded_bytes: number; base_draft_rev: number | null }>()
      .catch(() => null);
    if (cur?.status === 'completed') {
      const committedRev = cur.base_draft_rev !== null && cur.base_draft_rev !== undefined
        ? Number(cur.base_draft_rev) + 1
        : undefined;
      return c.json({ ok: true, draftRev: committedRev, submissionId: cur.submission_id, r2Key: cur.r2_key, sizeBytes: cur.uploaded_bytes, pageCount: 0 });
    }
    if (destCopied || !destWriteAttempted) {
      // Either promotion succeeded (preserve in `assembled`) or failed transiently before touching destination (retryable)!
      return preserveForRetry('Transient error finalizing upload; please retry /presign/complete');
    }
    // Ambiguous failure mid-copy -> preserve in `assembled` so retry probes destination HEAD first instead of destroying a 500 MiB upload!
    return preserveForRetry('Transient storage error during promotion; please retry /presign/complete');
  }
});

// Single-stream Direct Upload (<= 8 MiB, atomic slot+quota reservation BEFORE reading body, base-slot CAS!)
apiRoutes.put('/api/v1/uploads/direct', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session, viaApiKey } = auth;

  const allowed = await checkRateLimit(c.env.DB, `upload:${session.userId}`, 60, 60);
  if (!allowed) return c.json({ error: 'Upload rate limit exceeded' }, 429);

  const maxDirectBytes = Math.min(MAX_DIRECT_BYTES_CAP, Number(c.env.MAX_DIRECT_UPLOAD_BYTES || MAX_DIRECT_BYTES_CAP));
  const declaredLen = Number(c.req.header('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > maxDirectBytes) {
    return c.json({ error: `File exceeds direct limit (${maxDirectBytes} bytes). Use multipart /api/v1/uploads/init.` }, 413);
  }

  const submissionId = c.req.query('submissionId') || undefined;
  const sub = await getOrCreateEditableSubmission(c.env, submissionId, session.userId, viaApiKey);
  if (!sub) {
    return c.json({ error: 'A valid editable submissionId owned by your account is required' }, 400);
  }
  const expectedDraftRevQ = c.req.query('expectedDraftRev');
  if (expectedDraftRevQ !== undefined && expectedDraftRevQ !== '') {
    const reqRev = Number(expectedDraftRevQ);
    if (!Number.isInteger(reqRev) || reqRev !== Number(sub.draft_rev)) {
      return c.json({ error: 'Draft was modified in another tab; please refresh before uploading' }, 409);
    }
  }

  const filename = (c.req.query('filename') ?? 'paper.pdf').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const kind: 'pdf' | 'src' = c.req.query('kind') === 'src' ? 'src' : 'pdf';
  const contentType = kind === 'pdf' ? 'application/pdf' : 'application/gzip';
  const uploadId = `up_${randomToken(12)}`;
  const claimToken = `ct_${randomToken(12)}`;
  const r2Key = immutableUploadKey(uploadId, kind);

  // Capture exact base slot BEFORE reading body so a slow older upload can NEVER displace a newer acknowledged file!
  const baseDraftRev = Number(sub.draft_rev);
  const baseR2Key = kind === 'pdf' ? sub.pdf_r2_key : sub.src_r2_key;
  const basePrevSize = kind === 'pdf' ? sub.pdf_size_bytes : sub.src_size_bytes;
  const preReserveBytes = Number.isInteger(declaredLen) && declaredLen > 0 ? declaredLen : maxDirectBytes;
  if (activeDirectBufferBytes + preReserveBytes > MAX_ISOLATE_DIRECT_BUFFER_BYTES) {
    c.header('Retry-After', '2');
    return c.json({ error: 'Upload memory pool temporarily saturated; please retry shortly or use presigned upload', retryable: true }, 503);
  }
  activeDirectBufferBytes += preReserveBytes;
  let directMemReleased = false;
  const releaseDirectMem = () => {
    if (!directMemReleased) {
      directMemReleased = true;
      activeDirectBufferBytes = Math.max(0, activeDirectBufferBytes - preReserveBytes);
    }
  };

  let reserveRes: D1Result[];
  try {
    // Atomically occupy an active upload slot, verify editable draft + pending reclaim cap, refresh draft activity, AND reserve byte allowance BEFORE buffering ANY body bytes into Worker RAM!
    reserveRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO multipart_uploads (
           upload_id, upload_protocol, r2_key, user_id, submission_id, base_draft_rev, base_r2_key, file_kind,
           filename, content_type, expected_size, reserved_bytes, claim_token, status
         )
         SELECT ?, 'direct', ?, id, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completing'
         FROM users
         WHERE id = ? AND storage_used_bytes + ? <= storage_quota_bytes
           AND EXISTS (SELECT 1 FROM submissions WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded') AND draft_rev = ?)
           AND (SELECT COUNT(*) FROM multipart_uploads WHERE user_id = ? AND status IN ('in_progress', 'completing', 'aborting', 'assembled')) < ?
           AND (SELECT COUNT(*) FROM r2_reclaims WHERE user_id = ? AND ready_after_ms <= ?) < ?`
      ).bind(
        uploadId,
        r2Key,
        sub.id,
        baseDraftRev,
        baseR2Key,
        kind,
        filename,
        contentType,
        preReserveBytes,
        preReserveBytes,
        claimToken,
        session.userId,
        preReserveBytes,
        sub.id,
        session.userId,
        baseDraftRev,
        session.userId,
        MAX_ACTIVE_UPLOADS_PER_USER,
        session.userId,
        Date.now(),
        MAX_PENDING_RECLAIMS_PER_USER
      ),
      c.env.DB.prepare(
        `UPDATE users
         SET storage_used_bytes = storage_used_bytes + ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ?)`
      ).bind(preReserveBytes, session.userId, uploadId),
      c.env.DB.prepare(
        `UPDATE submissions
         SET updated_at = datetime('now')
         WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')
           AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ?)`
      ).bind(sub.id, session.userId, uploadId),
    ]);
  } catch (err) {
    releaseDirectMem();
    throw err;
  }

  if (!reserveRes[0]?.meta || reserveRes[0].meta.changes === 0) {
    releaseDirectMem();
    return c.json({ error: 'Storage quota exceeded or too many active uploads in progress' }, 413);
  }

  const failDirect = async (
    msg: string,
    statusCode: 400 | 409 | 413 | 422 | 500 | 503,
    r2Touched: boolean,
    ambiguousR2Write = false
  ) => {
    const abortDoneToken = `ad_${randomToken(12)}`;
    const abortedGuard = `EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'aborted' AND claim_token = ?)`;
    const readyAfterMs = ambiguousR2Write ? Date.now() + 900_000 : 0;
    const cleanupStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, r2_reconciled = ?, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
      ).bind(abortDoneToken, r2Touched ? 0 : 1, uploadId, claimToken),
      r2Touched
        ? c.env.DB.prepare(
            `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
             SELECT ?, ?, ?, ?, ? WHERE ${abortedGuard}
             ON CONFLICT(r2_key) DO UPDATE SET
               user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
               bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
               ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
               token = excluded.token,
               rev = r2_reclaims.rev + 1`
          ).bind(r2Key, session.userId, preReserveBytes, readyAfterMs, `rc_${randomToken(12)}`, uploadId, abortDoneToken)
        : c.env.DB.prepare(
            `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${abortedGuard}`
          ).bind(preReserveBytes, session.userId, uploadId, abortDoneToken),
    ];
    if (r2Touched) {
      // Unconditional R2 deletion backstop (bytes=0, user_id=NULL) with matching settlement deadline and fresh non-reusable token!
      cleanupStmts.push(
        c.env.DB.prepare(
          `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token) VALUES (?, NULL, 0, ?, ?)
           ON CONFLICT(r2_key) DO UPDATE SET
             ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
             token = excluded.token,
             rev = r2_reclaims.rev + 1`
        ).bind(r2Key, readyAfterMs, `rc_${randomToken(12)}`)
      );
    }
    await c.env.DB.batch(cleanupStmts);
    // Process immediately ONLY when R2 write outcome is known settled (never while an ambiguous PUT may still commit!)
    if (r2Touched && !ambiguousR2Write) {
      await processReclaimEntry(c.env, r2Key).catch(() => {});
    }
    return c.json({ error: msg, ...(statusCode === 503 ? { retryable: true } : {}) }, statusCode);
  };

  let r2Touched = false;
  let r2PutSettled = false;
  try {
    const knownExactLen = Number.isInteger(declaredLen) && declaredLen > 0 ? declaredLen : undefined;
    const streamed = await readStreamSingleAlloc(c.req.raw.body, preReserveBytes, knownExactLen);
    if (!streamed.ok) {
      return failDirect(`File exceeds direct limit or reserved size (${preReserveBytes} bytes).`, 413, false);
    }
    const bodyBytes = streamed.bytes;
    if (bodyBytes.byteLength === 0) {
      return failDirect('Empty file upload', 400, false);
    }

    let pageCount = 0;
    if (kind === 'pdf') {
      const validation = await validatePdfBuffer(bodyBytes, { isolatePooled: true });
      if (!validation.valid) {
        if (validation.inconclusive && validation.error?.includes('memory pool')) {
          c.header('Retry-After', '2');
          return failDirect(validation.error, 503, false);
        }
        return failDirect(
          validation.error || 'Uploaded file is not a valid readable PDF',
          validation.inconclusive ? 422 : 400,
          false
        );
      }
      pageCount = validation.pageCount;
    }

    // Recheck exclusive claim ownership AFTER reading body and BEFORE touching R2!
    // If cron already took over & refunded this slow request, abort cleanly with zero R2 writes.
    const stillOwned = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM multipart_uploads WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
    )
      .bind(uploadId, claimToken)
      .first<{ ok: number }>();
    if (!stillOwned) {
      return c.json({ error: 'Upload claim expired before storage write; please retry' }, 409);
    }

    const sha256 = await sha256Hex(bodyBytes);
    r2Touched = true;
    const putObj = await c.env.PDF_BUCKET.put(r2Key, bodyBytes, {
      httpMetadata: { contentType },
      customMetadata: {
        userId: session.userId,
        submissionId: sub.id,
        filename,
        sha256,
      },
    });
    r2PutSettled = true;
    const uploadedEtag = putObj?.httpEtag ?? null;

    const colPrefix = kind === 'pdf' ? 'pdf' : 'src';
    const nextRev = baseDraftRev + 1;
    const refundExcess = Math.max(0, preReserveBytes - bodyBytes.byteLength);
    const attachGuard = `EXISTS (SELECT 1 FROM submissions WHERE id = ? AND draft_rev = ? AND ${colPrefix}_r2_key = ?)`;

    // Strictly compare against the INITIATED baseDraftRev & baseR2Key (never re-read & clobber a newer upload!)
    const attachStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE submissions
         SET ${colPrefix}_r2_key = ?, ${colPrefix}_filename = ?, ${colPrefix}_size_bytes = ?,
             ${kind === 'pdf' ? 'pdf_sha256 = ?, pdf_etag = ?, pdf_pages = ?,' : ''}
             draft_rev = ?, status = 'files_uploaded', updated_at = datetime('now')
         WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')
           AND draft_rev = ? AND COALESCE(${colPrefix}_r2_key, '') = COALESCE(?, '')
           AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'completing' AND claim_token = ?)`
      ).bind(
        ...(kind === 'pdf'
          ? [r2Key, filename, bodyBytes.byteLength, sha256, uploadedEtag, pageCount, nextRev, sub.id, session.userId, baseDraftRev, baseR2Key ?? '', uploadId, claimToken]
          : [r2Key, filename, bodyBytes.byteLength, nextRev, sub.id, session.userId, baseDraftRev, baseR2Key ?? '', uploadId, claimToken])
      ),
      c.env.DB.prepare(
        `UPDATE multipart_uploads
         SET status = 'completed', uploaded_bytes = ?, reserved_bytes = 0, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ? AND ${attachGuard}`
      ).bind(bodyBytes.byteLength, uploadId, claimToken, sub.id, nextRev, r2Key),
    ];

    if (refundExcess > 0) {
      attachStmts.push(
        c.env.DB.prepare(
          `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${attachGuard}`
        ).bind(refundExcess, session.userId, sub.id, nextRev, r2Key)
      );
    }

    if (baseR2Key && baseR2Key !== r2Key) {
      attachStmts.push(
        c.env.DB.prepare(
          `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
           SELECT ?, ?, ?, 0, ? WHERE ${attachGuard}
           ON CONFLICT(r2_key) DO UPDATE SET
             user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
             bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
             ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
             token = excluded.token,
             rev = r2_reclaims.rev + 1`
        ).bind(baseR2Key, session.userId, Math.max(0, Number(basePrevSize ?? 0)), `rc_${randomToken(12)}`, sub.id, nextRev, r2Key)
      );
    }

    const batchRes = await c.env.DB.batch(attachStmts);
    if (!batchRes[0]?.meta || batchRes[0].meta.changes === 0) {
      return failDirect('Submission was modified or published concurrently; please retry upload', 409, true);
    }

    if (baseR2Key && baseR2Key !== r2Key) {
      await processReclaimEntry(c.env, baseR2Key).catch(() => {});
    }

    return c.json({
      ok: true,
      uploadId,
      submissionId: sub.id,
      draftRev: nextRev,
      r2Key,
      filename,
      sizeBytes: bodyBytes.byteLength,
      sha256,
    });
  } catch (err) {
    console.error('[direct upload error]', uploadId, err);
    const cur = await c.env.DB.prepare(
      `SELECT r2_key, submission_id, status, uploaded_bytes, base_draft_rev FROM multipart_uploads WHERE upload_id = ?`
    )
      .bind(uploadId)
      .first<{ r2_key: string; submission_id: string | null; status: string; uploaded_bytes: number; base_draft_rev: number | null }>()
      .catch(() => null);
    if (cur?.status === 'completed') {
      const committedRev = cur.base_draft_rev !== null && cur.base_draft_rev !== undefined
        ? Number(cur.base_draft_rev) + 1
        : undefined;
      return c.json({
        ok: true,
        uploadId,
        draftRev: committedRev,
        submissionId: cur.submission_id,
        r2Key: cur.r2_key,
        filename,
        sizeBytes: cur.uploaded_bytes,
      });
    }
    return failDirect('Direct upload failed unexpectedly', 500, r2Touched, r2Touched && !r2PutSettled);
  } finally {
    releaseDirectMem();
  }
});

// Resumable Direct-to-R2 Multipart Upload: STEP 1 — Init (hardcoded content-type, active upload cap + atomic quota)
apiRoutes.post('/api/v1/uploads/init', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session, viaApiKey } = auth;

  const allowed = await checkRateLimit(c.env.DB, `upload:${session.userId}`, 60, 60);
  if (!allowed) return c.json({ error: 'Upload rate limit exceeded' }, 429);

  const parsed = await readBoundedJson<{
    submissionId?: string;
    expectedDraftRev?: number;
    filename?: string;
    contentType?: string;
    expectedSize?: number;
    fileKind?: 'pdf' | 'src';
  }>(c, 16_384);
  if (!parsed.ok) {
    return c.json({ error: parsed.status === 413 ? 'Payload too large' : 'Invalid JSON' }, parsed.status);
  }
  const body = parsed.data;

  const maxPdfBytes = Number(c.env.MAX_SUBMISSION_PDF_BYTES || DEFAULT_MAX_PDF_BYTES);
  const expectedSize = Number(body.expectedSize ?? 0);
  if (!Number.isFinite(expectedSize) || !Number.isInteger(expectedSize) || expectedSize <= 0 || expectedSize > maxPdfBytes) {
    return c.json({ error: `expectedSize must be between 1 and ${maxPdfBytes} bytes` }, 400);
  }

  const sub = await getOrCreateEditableSubmission(c.env, body.submissionId, session.userId, viaApiKey);
  if (!sub) {
    return c.json({ error: 'A valid editable submissionId owned by your account is required' }, 400);
  }
  if (body.expectedDraftRev !== undefined && body.expectedDraftRev !== null) {
    const reqRev = Number(body.expectedDraftRev);
    if (!Number.isInteger(reqRev) || reqRev !== Number(sub.draft_rev)) {
      return c.json({ error: 'Draft was modified in another tab; please refresh before uploading' }, 409);
    }
  }

  const fileKind: 'pdf' | 'src' = body.fileKind === 'src' ? 'src' : 'pdf';
  const filename = (body.filename ?? 'paper.pdf').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  // STRICTLY ignore client-supplied contentType (prevents stored XSS on R2 CDN domains!)
  const contentType = fileKind === 'pdf' ? 'application/pdf' : 'application/gzip';
  const localId = `mp_${randomToken(12)}`;
  const r2Key = immutableUploadKey(localId, fileKind);
  const baseDraftRev = Number(sub.draft_rev);
  const baseR2Key = fileKind === 'pdf' ? sub.pdf_r2_key : sub.src_r2_key;

  const mp = await c.env.PDF_BUCKET.createMultipartUpload(r2Key, {
    httpMetadata: { contentType },
    customMetadata: {
      userId: session.userId,
      submissionId: sub.id,
      filename,
    },
  });

  try {
    const reserveRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO multipart_uploads (
           upload_id, upload_protocol, r2_key, user_id, submission_id, base_draft_rev, base_r2_key, file_kind,
           filename, content_type, expected_size, reserved_bytes, status
         )
         SELECT ?, 'multipart', ?, id, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress'
         FROM users
         WHERE id = ? AND storage_used_bytes + ? <= storage_quota_bytes
           AND EXISTS (SELECT 1 FROM submissions WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded') AND draft_rev = ?)
           AND (SELECT COUNT(*) FROM multipart_uploads WHERE user_id = ? AND status IN ('in_progress', 'completing', 'aborting', 'assembled')) < ?
           AND (SELECT COUNT(*) FROM r2_reclaims WHERE user_id = ? AND ready_after_ms <= ?) < ?`
      ).bind(
        mp.uploadId,
        r2Key,
        sub.id,
        baseDraftRev,
        baseR2Key,
        fileKind,
        filename,
        contentType,
        expectedSize,
        expectedSize,
        session.userId,
        expectedSize,
        sub.id,
        session.userId,
        baseDraftRev,
        session.userId,
        MAX_ACTIVE_UPLOADS_PER_USER,
        session.userId,
        Date.now(),
        MAX_PENDING_RECLAIMS_PER_USER
      ),
      c.env.DB.prepare(
        `UPDATE users
         SET storage_used_bytes = storage_used_bytes + ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ?)`
      ).bind(expectedSize, session.userId, mp.uploadId),
      c.env.DB.prepare(
        `UPDATE submissions
         SET updated_at = datetime('now')
         WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')
           AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ?)`
      ).bind(sub.id, session.userId, mp.uploadId),
    ]);

    if (!reserveRes[0]?.meta || reserveRes[0].meta.changes === 0) {
      await mp.abort().catch(() => {});
      return c.json({ error: 'Storage quota exceeded or too many active uploads in progress (max 10)' }, 413);
    }
  } catch (err) {
    await mp.abort().catch(() => {});
    throw err;
  }
  await dispatchUploadExpiry(c.env, mp.uploadId);

  return c.json({
    ok: true,
    uploadId: mp.uploadId,
    submissionId: sub.id,
    r2Key,
    partSizeBytes: Number(c.env.MULTIPART_CHUNK_BYTES || 8_388_608),
    maxParts: MAX_MULTIPART_PARTS,
  });
});

// Resumable Direct-to-R2 Multipart Upload: STEP 2 — Serialized Per-Part Reservation (exact part_rev + attempt_token)!
apiRoutes.put('/api/v1/uploads/:uploadId/part', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session } = auth;

  const partAllowed = await checkRateLimit(c.env.DB, `upload_part:${session.userId}`, 240, 60);
  if (!partAllowed) return c.json({ error: 'Upload part rate limit exceeded' }, 429);

  const uploadId = c.req.param('uploadId');
  const rawPartNum = (c.req.query('partNumber') ?? '').trim();
  const partNumber = /^\d+$/.test(rawPartNum) ? Number(rawPartNum) : -1;
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_MULTIPART_PARTS) {
    return c.json({ error: `Invalid partNumber (1..${MAX_MULTIPART_PARTS})` }, 400);
  }

  const record = await c.env.DB.prepare(
    `SELECT u.r2_key, u.expected_size, u.uploaded_bytes, u.part_rev,
            COALESCE((SELECT size_bytes FROM multipart_parts WHERE upload_id = u.upload_id AND part_number = ?), 0) AS existing_part_bytes
     FROM multipart_uploads u
     WHERE u.upload_id = ? AND u.user_id = ? AND u.upload_protocol = 'multipart' AND u.status = 'in_progress'
       AND u.created_at >= datetime('now', '-6 hours')`
  )
    .bind(partNumber, uploadId, session.userId)
    .first<{ r2_key: string; expected_size: number; uploaded_bytes: number; part_rev: number; existing_part_bytes: number }>();

  if (!record) return c.json({ error: 'Multipart upload session not found' }, 404);
  if (!c.req.raw.body) return c.json({ error: 'Empty part body' }, 400);

  const contentLenHdr = c.req.header('content-length');
  const declaredPartBytes = contentLenHdr ? Number(contentLenHdr) : NaN;
  if (!Number.isInteger(declaredPartBytes) || declaredPartBytes <= 0) {
    return c.json({ error: 'Explicit positive Content-Length header is required for multipart part uploads' }, 411);
  }
  if (declaredPartBytes > MAX_SINGLE_PART_BYTES) {
    return c.json({ error: `Part exceeds maximum allowed part size (${MAX_SINGLE_PART_BYTES} bytes)` }, 413);
  }
  const preReserveBytes = declaredPartBytes;

  const attemptToken = `pt_${randomToken(10)}`;

  // Reserve BOTH the exclusive part attempt AND its byte allowance in D1 BEFORE buffering ANY body bytes!
  // Atomically snapshots the settled previous (size_bytes, etag) inside SQLite (never using stale JS reads!),
  // keeps MAX(prev_size, preReserveBytes) charged while in flight, and advances part_rev on every transition!
  const partReserveRes = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE multipart_uploads
       SET uploaded_bytes = uploaded_bytes
             - COALESCE((SELECT size_bytes FROM multipart_parts WHERE upload_id = ? AND part_number = ?), 0)
             + MAX(COALESCE((SELECT size_bytes FROM multipart_parts WHERE upload_id = ? AND part_number = ?), 0), ?),
           part_rev = part_rev + 1,
           last_part_token = ?,
           updated_at = datetime('now')
       WHERE upload_id = ? AND user_id = ? AND upload_protocol = 'multipart' AND status = 'in_progress'
         AND created_at >= datetime('now', '-6 hours')
         AND NOT EXISTS (
           SELECT 1 FROM multipart_parts
           WHERE upload_id = ? AND part_number = ?
             AND attempt_token IS NOT NULL
         )
         AND (
           uploaded_bytes
           - COALESCE((SELECT size_bytes FROM multipart_parts WHERE upload_id = ? AND part_number = ?), 0)
           + MAX(COALESCE((SELECT size_bytes FROM multipart_parts WHERE upload_id = ? AND part_number = ?), 0), ?)
         ) <= expected_size`
    ).bind(
      uploadId, partNumber,
      uploadId, partNumber, preReserveBytes,
      attemptToken,
      uploadId, session.userId,
      uploadId, partNumber,
      uploadId, partNumber,
      uploadId, partNumber, preReserveBytes
    ),
    c.env.DB.prepare(
      `INSERT INTO multipart_parts (upload_id, part_number, size_bytes, etag, attempt_token, prev_size_bytes, prev_etag, updated_at)
       SELECT ?, ?, ?, '', ?, 0, '', datetime('now')
       WHERE EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND last_part_token = ?)
       ON CONFLICT(upload_id, part_number) DO UPDATE SET
         prev_size_bytes = multipart_parts.size_bytes,
         prev_etag = multipart_parts.etag,
         size_bytes = MAX(multipart_parts.size_bytes, excluded.size_bytes),
         attempt_token = excluded.attempt_token,
         updated_at = datetime('now')
       WHERE multipart_parts.attempt_token IS NULL`
    ).bind(uploadId, partNumber, preReserveBytes, attemptToken, uploadId, attemptToken),
  ]);

  if (!partReserveRes[0]?.meta || partReserveRes[0].meta.changes === 0) {
    return c.json({ error: 'Part exceeds declared expectedSize or another part write is in progress; please retry' }, 409);
  }

  // Helper to cleanly restore the exact SQL-captured previous part state ONLY when THIS attempt never touched R2!
  // NEVER delete the row if `prev_size_bytes > 0` (an earlier unsettled R2 part write MUST stay charged in uploaded_bytes!).
  const rollbackPreR2 = async (errMsg: string, statusCode: 400 | 413) => {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE multipart_parts
         SET size_bytes = prev_size_bytes, etag = prev_etag, attempt_token = NULL,
             prev_size_bytes = 0, prev_etag = '', updated_at = datetime('now')
         WHERE upload_id = ? AND part_number = ? AND attempt_token = ? AND (prev_etag != '' OR prev_size_bytes > 0)`
      ).bind(uploadId, partNumber, attemptToken),
      c.env.DB.prepare(
        `DELETE FROM multipart_parts
         WHERE upload_id = ? AND part_number = ? AND attempt_token = ? AND prev_etag = '' AND prev_size_bytes = 0`
      ).bind(uploadId, partNumber, attemptToken),
      c.env.DB.prepare(
        `UPDATE multipart_uploads
         SET uploaded_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM multipart_parts WHERE upload_id = ?),
             part_count = (SELECT COUNT(*) FROM multipart_parts WHERE upload_id = ? AND etag != ''),
             part_rev = part_rev + 1,
             updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'in_progress'`
      ).bind(uploadId, uploadId, uploadId),
    ]).catch(() => {});
    return c.json({ error: errMsg }, statusCode);
  };

  const partBytes = declaredPartBytes;
  const mp = c.env.PDF_BUCKET.resumeMultipartUpload(record.r2_key, uploadId);
  let uploaded: R2UploadedPart;
  try {
    if (typeof FixedLengthStream !== 'undefined') {
      const fls = new FixedLengthStream(partBytes);
      const pipePromise = c.req.raw.body.pipeTo(fls.writable);
      pipePromise.catch(() => {});
      uploaded = await mp.uploadPart(partNumber, fls.readable);
      await pipePromise;
    } else {
      const streamed = await readStreamSingleAlloc(c.req.raw.body, partBytes, partBytes);
      if (!streamed.ok || streamed.bytes.byteLength !== partBytes) {
        return rollbackPreR2('Part stream size mismatch', 400);
      }
      uploaded = await mp.uploadPart(partNumber, streamed.bytes);
    }
  } catch (err) {
    // R2 write outcome is UNCERTAIN: NEVER erase an acknowledged part or release byte allowance!
    // Retaining attempt_token + charged size_bytes keeps byte accounting strict until client aborts or cron reclaims!
    return c.json({ error: `Failed to upload part to storage (abort upload to release): ${String(err)}` }, 502);
  }

  const confirmRes = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE multipart_parts
       SET size_bytes = ?, etag = ?, attempt_token = NULL, prev_size_bytes = 0, prev_etag = '', updated_at = datetime('now')
       WHERE upload_id = ? AND part_number = ? AND attempt_token = ?
         AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'in_progress')`
    ).bind(partBytes, uploaded.etag, uploadId, partNumber, attemptToken, uploadId),
    c.env.DB.prepare(
      `UPDATE multipart_uploads
       SET uploaded_bytes = (SELECT COALESCE(SUM(size_bytes), 0) FROM multipart_parts WHERE upload_id = ?),
           part_count = (SELECT COUNT(*) FROM multipart_parts WHERE upload_id = ? AND etag != ''),
           part_rev = part_rev + 1,
           updated_at = datetime('now')
       WHERE upload_id = ? AND status = 'in_progress'`
    ).bind(uploadId, uploadId, uploadId),
  ]);

  if (!confirmRes[0]?.meta || confirmRes[0].meta.changes === 0 || !confirmRes[1]?.meta || confirmRes[1].meta.changes === 0) {
    return c.json({ error: 'Part upload reservation expired, was superseded, or parent upload is no longer active; please retry' }, 409);
  }

  return c.json({
    ok: true,
    partNumber: uploaded.partNumber,
    etag: uploaded.etag,
  });
});

// Resumable Direct-to-R2 Multipart Upload: STEP 3 — Verified Manifest + Exclusive claim_token + Ambiguous Complete Recovery!
apiRoutes.post('/api/v1/uploads/:uploadId/complete', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session } = auth;

  const uploadId = c.req.param('uploadId');
  const parsed = await readBoundedJson<{ parts?: unknown[] }>(c, 65_536);
  if (!parsed.ok) {
    return c.json({ error: parsed.status === 413 ? 'Payload too large' : 'Invalid JSON' }, parsed.status);
  }
  const body = parsed.data;
  if (!Array.isArray(body.parts) || body.parts.length === 0 || body.parts.length > MAX_MULTIPART_PARTS) {
    return c.json({ error: `parts array required (1..${MAX_MULTIPART_PARTS})` }, 400);
  }

  // Strictly validate manifest element types BEFORE claiming `completing` (prevents throwing before mp.complete!)
  const inputParts: { partNumber: number; etag: string }[] = [];
  const preSeen = new Set<number>();
  for (const raw of body.parts) {
    if (!raw || typeof raw !== 'object') {
      return c.json({ error: 'Each part entry must be an object with numeric partNumber and string etag' }, 400);
    }
    const pn = (raw as Record<string, unknown>).partNumber;
    const etag = (raw as Record<string, unknown>).etag;
    if (typeof pn !== 'number' || !Number.isInteger(pn) || pn < 1 || pn > MAX_MULTIPART_PARTS || preSeen.has(pn)) {
      return c.json({ error: 'Invalid or duplicate partNumber in manifest' }, 400);
    }
    if (typeof etag !== 'string' || etag.length === 0 || etag.length > 256) {
      return c.json({ error: 'Invalid etag in manifest' }, 400);
    }
    preSeen.add(pn);
    inputParts.push({ partNumber: pn, etag });
  }

  const claimToken = `ct_${randomToken(12)}`;
  // Atomically claim 'completing' from:
  //  1) 'in_progress' (normal first attempt, zero in-flight parts),
  //  2) 'assembled' (resuming validation/attachment after a transient error post-mp.complete), OR
  //  3) stale 'completing' (> 2m old — recovers both pre-manifest Worker crash AND post-manifest crash!)
  const claimed = await c.env.DB.prepare(
    `UPDATE multipart_uploads
     SET status = 'completing', claim_token = ?, updated_at = datetime('now')
     WHERE upload_id = ? AND user_id = ? AND upload_protocol = 'multipart'
       AND (
         (status = 'in_progress' AND NOT EXISTS (SELECT 1 FROM multipart_parts WHERE upload_id = multipart_uploads.upload_id AND attempt_token IS NOT NULL))
         OR status = 'assembled'
         OR (status = 'completing' AND updated_at < datetime('now', '-2 minutes'))
       )
     RETURNING r2_key, submission_id, base_draft_rev, base_r2_key, file_kind, filename, expected_size, reserved_bytes, uploaded_bytes, assembled_etag, uploaded_parts_json`
  )
    .bind(claimToken, uploadId, session.userId)
    .first<{
      r2_key: string;
      submission_id: string | null;
      base_draft_rev: number | null;
      base_r2_key: string | null;
      file_kind: string;
      filename: string;
      expected_size: number;
      reserved_bytes: number;
      uploaded_bytes: number;
      assembled_etag: string | null;
      uploaded_parts_json: string;
    }>();

  if (!claimed) {
    const existing = await c.env.DB.prepare(
      `SELECT r2_key, status, uploaded_bytes, base_draft_rev, uploaded_parts_json FROM multipart_uploads
       WHERE upload_id = ? AND user_id = ? AND upload_protocol = 'multipart'`
    )
      .bind(uploadId, session.userId)
      .first<{ r2_key: string; status: string; uploaded_bytes: number; base_draft_rev: number | null; uploaded_parts_json: string }>();
    if (existing?.status === 'completed') {
      // Verify caller's manifest matches the frozen manifest that was actually assembled & completed!
      const sortedCaller = [...inputParts].sort((a, b) => a.partNumber - b.partNumber);
      if (existing.uploaded_parts_json && existing.uploaded_parts_json !== '[]' && existing.uploaded_parts_json !== JSON.stringify(sortedCaller)) {
        return c.json({ error: 'Part manifest differs from already-completed upload; start a new upload ID for modified parts' }, 409);
      }
      const existingObj = await c.env.PDF_BUCKET.head(existing.r2_key);
      // Return ONLY the exact draft revision committed by THIS upload (`base_draft_rev + 1`), NEVER a newer tab's edit!
      const committedRev = existing.base_draft_rev !== null && existing.base_draft_rev !== undefined
        ? Number(existing.base_draft_rev) + 1
        : undefined;
      return c.json({
        ok: true,
        draftRev: committedRev,
        r2Key: existing.r2_key,
        etag: existingObj?.httpEtag ?? '',
        sizeBytes: existingObj?.size ?? existing.uploaded_bytes,
        pageCount: 0,
      });
    }
    if (existing?.status === 'in_progress') {
      return c.json({ error: 'Upload has unsettled in-flight parts; wait for parts to finish or abort and restart', retryable: true }, 409);
    }
    if (existing?.status === 'completing') {
      return c.json({ error: 'Multipart upload finalization already in progress; please retry shortly', retryable: true }, 409);
    }
    return c.json({ error: 'Multipart upload session not found or already finalizing' }, 404);
  }

  const hasFrozenManifest = Boolean(claimed.uploaded_parts_json && claimed.uploaded_parts_json !== '[]');
  const rollbackToInProgress = async (errMsg: string, statusCode: 400 | 409) => {
    // NEVER reopen `in_progress` once a completion manifest has been frozen (`uploaded_parts_json != '[]'`)!
    await c.env.DB.prepare(
      `UPDATE multipart_uploads
       SET status = CASE WHEN uploaded_parts_json != '[]' THEN 'assembled' ELSE 'in_progress' END,
           claim_token = NULL, updated_at = datetime('now')
       WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
    )
      .bind(uploadId, claimToken)
      .run()
      .catch(() => {});
    return c.json({ error: errMsg }, statusCode);
  };

  const abortClaim = async (
    errMsg: string,
    statusCode: 400 | 409 | 413 | 422 | 500 | 502,
    deleteCompletedObj: boolean,
    ambiguousObj = false
  ) => {
    const abortedGuard = `EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'aborted' AND claim_token = ?)`;
    const readyAfterMs = ambiguousObj ? Date.now() + 900_000 : 0;
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE multipart_uploads SET status = 'aborted', reserved_bytes = 0, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
      ).bind(uploadId, claimToken),
      ...(deleteCompletedObj
        ? [
            c.env.DB.prepare(
              `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
               SELECT ?, ?, ?, ?, ? WHERE ${abortedGuard}
               ON CONFLICT(r2_key) DO UPDATE SET
                 user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
                 bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
                 ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
                 token = excluded.token,
                 rev = r2_reclaims.rev + 1`
            ).bind(claimed.r2_key, session.userId, claimed.reserved_bytes, readyAfterMs, `rc_${randomToken(12)}`, uploadId, claimToken),
          ]
        : [
            c.env.DB.prepare(
              `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${abortedGuard}`
            ).bind(claimed.reserved_bytes, session.userId, uploadId, claimToken),
          ]),
    ]);
    // Process immediately ONLY when object state is settled (never while an ambiguous mp.complete may still commit!)
    if (deleteCompletedObj && !ambiguousObj) {
      await processReclaimEntry(c.env, claimed.r2_key).catch(() => {});
    }
    return c.json({ error: errMsg }, statusCode);
  };

  let mpCompleteAttempted = Boolean(claimed.assembled_etag);
  let mpCompleted = Boolean(claimed.assembled_etag);
  let verifiedParts: { partNumber: number; etag: string }[] = [];
  try {
    if (claimed.uploaded_parts_json && claimed.uploaded_parts_json !== '[]') {
      const parsedPrev = JSON.parse(claimed.uploaded_parts_json);
      if (Array.isArray(parsedPrev)) verifiedParts = parsedPrev;
    }
  } catch {
    verifiedParts = [];
  }
  let objSize = claimed.assembled_etag ? Number(claimed.uploaded_bytes) : 0;
  let objEtag = claimed.assembled_etag ?? '';
  try {
    if (claimed.r2_key.startsWith('staging/')) {
      return abortClaim('Invalid upload destination key', 400, false);
    }

    // Once a manifest has been frozen (`uploaded_parts_json != '[]'`), strictly verify caller's manifest matches!
    // Prevents acknowledging an assembled object with a DIFFERENT part manifest than what R2 assembled!
    const sortedInputParts = [...inputParts].sort((a, b) => a.partNumber - b.partNumber);
    if (claimed.uploaded_parts_json && claimed.uploaded_parts_json !== '[]') {
      if (claimed.uploaded_parts_json !== JSON.stringify(sortedInputParts)) {
        await c.env.DB.prepare(
          `UPDATE multipart_uploads SET status = 'assembled', claim_token = NULL, updated_at = datetime('now')
           WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
        )
          .bind(uploadId, claimToken)
          .run()
          .catch(() => {});
        return c.json({ error: 'Part manifest differs from frozen completion manifest; abort and start a new upload ID for modified parts' }, 409);
      }
    }

    // If resuming from `assembled` or an interrupted `completing` (after mp.complete succeeded before checkpoint!),
    // probe immutable destination key first; strictly distinguish a transport error (`undefined` -> 503 retry!)
    // from a confirmed miss (`null`) so a transient HEAD error NEVER discards an already-assembled object!
    if (!mpCompleted && claimed.uploaded_parts_json && claimed.uploaded_parts_json !== '[]') {
      let preHead: R2Object | null;
      try {
        preHead = await c.env.PDF_BUCKET.head(claimed.r2_key);
      } catch {
        // Release claim_token while keeping persisted uploaded_parts_json so caller can safely retry /complete!
        await c.env.DB.prepare(
          `UPDATE multipart_uploads SET status = 'assembled', claim_token = NULL, updated_at = datetime('now')
           WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
        )
          .bind(uploadId, claimToken)
          .run()
          .catch(() => {});
        return c.json({ error: 'Transient storage check error during completion recovery; please retry /complete', retryable: true }, 503);
      }
      if (preHead) {
        mpCompleteAttempted = true;
        mpCompleted = true;
        objSize = preHead.size;
        objEtag = preHead.httpEtag;
      }
    }

    if (!mpCompleted) {
      verifiedParts = [];
      // Block completion if ANY part still has an unsettled in-flight write!
      const unsettledRow = await c.env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM multipart_parts WHERE upload_id = ? AND attempt_token IS NOT NULL`
      )
        .bind(uploadId)
        .first<{ cnt: number }>();
      if (Number(unsettledRow?.cnt ?? 0) > 0) {
        return rollbackToInProgress('Upload has unsettled in-flight parts; wait for parts to finish or abort and restart', 409);
      }

      const dbPartsRes = await c.env.DB.prepare(
        `SELECT part_number, size_bytes, etag FROM multipart_parts WHERE upload_id = ? AND etag != '' AND attempt_token IS NULL ORDER BY part_number ASC`
      )
        .bind(uploadId)
        .all<{ part_number: number; size_bytes: number; etag: string }>();

      const dbPartMap = new Map<number, { size_bytes: number; etag: string }>();
      for (const p of dbPartsRes.results ?? []) {
        dbPartMap.set(Number(p.part_number), { size_bytes: Number(p.size_bytes), etag: p.etag });
      }

      let manifestTotalBytes = 0;

      const verifiedWithSizes: Array<{ partNumber: number; etag: string; sizeBytes: number }> = [];
      for (const p of inputParts) {
        const recorded = dbPartMap.get(p.partNumber);
        if (!recorded || recorded.etag !== p.etag) {
          return rollbackToInProgress(`Part ${p.partNumber} does not match recorded server ETag`, 400);
        }
        manifestTotalBytes += recorded.size_bytes;
        verifiedParts.push({ partNumber: p.partNumber, etag: recorded.etag });
        verifiedWithSizes.push({ partNumber: p.partNumber, etag: recorded.etag, sizeBytes: recorded.size_bytes });
      }

      if (manifestTotalBytes !== claimed.expected_size) {
        return rollbackToInProgress(
          `Verified parts total (${manifestTotalBytes} bytes) does not match declared expectedSize (${claimed.expected_size} bytes)`,
          400
        );
      }

      verifiedParts.sort((a, b) => a.partNumber - b.partNumber);
      verifiedWithSizes.sort((a, b) => a.partNumber - b.partNumber);
      // Pre-validate R2's exact multipart layout rules BEFORE calling mp.complete() so invalid part sizes
      // return 400 with the upload still open (`in_progress`) rather than triggering abort cleanup!
      if (verifiedWithSizes.length > 1) {
        const MIN_R2_PART_BYTES = 5 * 1024 * 1024;
        const expectedNonFinalSize = verifiedWithSizes[0].sizeBytes;
        const badParts: number[] = [];
        for (let i = 0; i < verifiedWithSizes.length - 1; i++) {
          const sz = verifiedWithSizes[i].sizeBytes;
          if (sz < MIN_R2_PART_BYTES || sz !== expectedNonFinalSize) {
            badParts.push(verifiedWithSizes[i].partNumber);
          }
        }
        const lastPart = verifiedWithSizes[verifiedWithSizes.length - 1];
        if (lastPart.sizeBytes > expectedNonFinalSize) {
          badParts.push(lastPart.partNumber);
        }
        if (badParts.length > 0) {
          return rollbackToInProgress(
            `Invalid R2 multipart part layout on part(s) ${badParts.join(', ')}: non-final parts must be >= 5 MiB and equal size, and final part <= non-final part size`,
            400
          );
        }
      }

      // Persist verified part manifest BEFORE calling R2 mp.complete() and verify our exclusive claim is STILL active!
      const manifestRes = await c.env.DB.prepare(
        `UPDATE multipart_uploads SET uploaded_parts_json = ?, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
      )
        .bind(JSON.stringify(verifiedParts), uploadId, claimToken)
        .run();
      if (!manifestRes.meta || manifestRes.meta.changes === 0) {
        return c.json({ error: 'Upload completion claim expired before storage finalize; please retry', retryable: true }, 409);
      }

      const mp = c.env.PDF_BUCKET.resumeMultipartUpload(claimed.r2_key, uploadId);

      mpCompleteAttempted = true;
      try {
        const obj = await mp.complete(verifiedParts);
        objSize = obj.size;
        objEtag = obj.httpEtag;
        mpCompleted = true;
      } catch (err) {
        // Check whether R2 actually completed the object despite returning a transport/ambiguous error!
        const headAfterErr = await c.env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
        if (headAfterErr) {
          objSize = headAfterErr.size;
          objEtag = headAfterErr.httpEtag;
          mpCompleted = true;
        } else if (headAfterErr === undefined) {
          // Transient follow-up HEAD failure: keep manifest & move to `assembled` so caller can retry /complete!
          await c.env.DB.prepare(
            `UPDATE multipart_uploads SET status = 'assembled', claim_token = NULL, updated_at = datetime('now')
             WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
          )
            .bind(uploadId, claimToken)
            .run()
            .catch(() => {});
          return c.json({ error: 'Transient storage verification error after completion; please retry /complete', retryable: true }, 503);
        } else if (/InvalidPart|EntityTooSmall|NoSuchUpload|10024|InvalidArgument|EntityTooLarge/i.test(String(err))) {
          // Definitive R2 multipart rejection: retain in `aborting` until cron confirms mp.abort()!
          await c.env.DB.prepare(
            `UPDATE multipart_uploads
             SET status = 'aborting', claim_token = NULL, updated_at = datetime('now')
             WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
          )
            .bind(uploadId, claimToken)
            .run()
            .catch(() => {});
          return c.json(
            { error: `Multipart completion rejected by storage (${String(err)})` },
            400
          );
        } else {
          // Transient R2/network failure after mp.complete() may have reached R2: freeze manifest in `assembled`
          // (so `/part` cannot mutate parts!) and allow retrying `/complete` against that exact frozen manifest!
          await c.env.DB.prepare(
            `UPDATE multipart_uploads SET status = 'assembled', claim_token = NULL, updated_at = datetime('now')
             WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
          )
            .bind(uploadId, claimToken)
            .run()
            .catch(() => {});
          c.header('Retry-After', '2');
          return c.json(
            { error: 'Transient storage error during multipart completion; please retry /complete', retryable: true },
            503
          );
        }
      }

      // Immediately persist durable `assembled_etag` & `uploaded_bytes` so a transient validation/D1 failure
      // can resume cleanly without discarding the assembled multi-hundred-MB object!
      await c.env.DB.prepare(
        `UPDATE multipart_uploads
         SET uploaded_bytes = ?, assembled_etag = ?, uploaded_parts_json = ?, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
      )
        .bind(objSize, objEtag, JSON.stringify(verifiedParts), uploadId, claimToken)
        .run()
        .catch(() => {});
    }

    const maxPdfBytes = Number(c.env.MAX_SUBMISSION_PDF_BYTES || DEFAULT_MAX_PDF_BYTES);
    if (objSize > maxPdfBytes || objSize !== claimed.expected_size) {
      return abortClaim('Completed object size does not match declared expectedSize or exceeds limit', 400, true);
    }

    let pageCount = 0;
    let validatedEtag = objEtag;
    if (claimed.file_kind === 'pdf') {
      const validation = await validatePdfInR2(c.env.PDF_BUCKET, claimed.r2_key, {
        maxReads: 512,
        maxTreeNodes: 16_384,
        maxXrefRows: 262_144,
        maxInflateTotal: 16_777_216,
        isolatePooled: true,
      });
      if (!validation.valid) {
        if (validation.retryable || (validation.inconclusive && !validation.etag)) {
          await c.env.DB.prepare(
            `UPDATE multipart_uploads
             SET status = 'assembled', claim_token = NULL,
                 assembled_etag = COALESCE(NULLIF(?, ''), assembled_etag),
                 uploaded_bytes = CASE WHEN ? > 0 THEN ? ELSE uploaded_bytes END,
                 updated_at = datetime('now')
             WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
          )
            .bind(objEtag, objSize, objSize, uploadId, claimToken)
            .run()
            .catch(() => {});
          c.header('Retry-After', '2');
          return c.json({ error: validation.error || 'Transient validation error; please retry /complete', retryable: true }, 503);
        }
        return abortClaim(
          validation.error || 'Invalid PDF file',
          validation.inconclusive ? 422 : 400,
          true
        );
      }
      pageCount = validation.pageCount;
      if (validation.etag) validatedEtag = validation.etag;
    }

    const sub = await getOwnedEditableSubmission(c.env, claimed.submission_id ?? undefined, session.userId);
    if (!sub) {
      return abortClaim('Submission is no longer editable', 409, true);
    }
    if (claimed.base_draft_rev === null || claimed.base_draft_rev === undefined) {
      return abortClaim('Upload predates draft-revision pinning; please start a fresh upload', 409, true);
    }

    const colPrefix = claimed.file_kind === 'pdf' ? 'pdf' : 'src';
    const expectedBaseRev = Number(claimed.base_draft_rev);
    const expectedBaseKey = claimed.base_r2_key;
    if (Number(sub.draft_rev) !== expectedBaseRev || (claimed.file_kind === 'pdf' ? sub.pdf_r2_key : sub.src_r2_key) !== expectedBaseKey) {
      return abortClaim('Submission was modified by a newer upload since this upload started; please retry', 409, true);
    }
    const prevKey = expectedBaseKey;
    const prevSize = claimed.file_kind === 'pdf' ? sub.pdf_size_bytes : sub.src_size_bytes;
    const nextRev = expectedBaseRev + 1;
    const attachGuard = `EXISTS (SELECT 1 FROM submissions WHERE id = ? AND draft_rev = ? AND ${colPrefix}_r2_key = ?)`;
    // Condition displaced-key reclaim strictly on THIS request's claim_token winning the completed state (prevents double-refund on takeover!)
    const completedGuard = `${attachGuard} AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'completed' AND claim_token = ?)`;

    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE submissions
         SET ${colPrefix}_r2_key = ?, ${colPrefix}_filename = ?, ${colPrefix}_size_bytes = ?,
             ${claimed.file_kind === 'pdf' ? 'pdf_sha256 = NULL, pdf_etag = ?, pdf_pages = ?,' : ''}
             draft_rev = ?, status = 'files_uploaded', updated_at = datetime('now')
         WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded')
           AND draft_rev = ? AND COALESCE(${colPrefix}_r2_key, '') = COALESCE(?, '')
           AND EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'completing' AND claim_token = ?)`
      ).bind(
        ...(claimed.file_kind === 'pdf'
          ? [claimed.r2_key, claimed.filename, objSize, validatedEtag || null, pageCount, nextRev, sub.id, session.userId, expectedBaseRev, prevKey ?? '', uploadId, claimToken]
          : [claimed.r2_key, claimed.filename, objSize, nextRev, sub.id, session.userId, expectedBaseRev, prevKey ?? '', uploadId, claimToken])
      ),
      c.env.DB.prepare(
        `UPDATE multipart_uploads
         SET status = 'completed', uploaded_bytes = ?, reserved_bytes = 0, uploaded_parts_json = ?, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ? AND ${attachGuard}`
      ).bind(objSize, JSON.stringify(verifiedParts), uploadId, claimToken, sub.id, nextRev, claimed.r2_key),
    ];

    if (prevKey && prevKey !== claimed.r2_key) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
           SELECT ?, ?, ?, 0, ? WHERE ${completedGuard}
           ON CONFLICT(r2_key) DO UPDATE SET
             user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
             bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
             ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
             token = excluded.token,
             rev = r2_reclaims.rev + 1`
        ).bind(prevKey, session.userId, Math.max(0, Number(prevSize ?? 0)), `rc_${randomToken(12)}`, sub.id, nextRev, claimed.r2_key, uploadId, claimToken)
      );
    }

    const batchRes = await c.env.DB.batch(stmts);
    if (!batchRes[0]?.meta || batchRes[0].meta.changes === 0) {
      return abortClaim('Submission was modified or published concurrently; please retry upload', 409, true);
    }

    if (prevKey && prevKey !== claimed.r2_key) {
      await processReclaimEntry(c.env, prevKey).catch(() => {});
    }

    return c.json({
      ok: true,
      draftRev: nextRev,
      r2Key: claimed.r2_key,
      etag: objEtag,
      sizeBytes: objSize,
      pageCount,
    });
  } catch (err) {
    console.error('[multipart/complete error]', uploadId, err);
    const cur = await c.env.DB.prepare(
      `SELECT r2_key, status, uploaded_bytes, base_draft_rev FROM multipart_uploads WHERE upload_id = ?`
    )
      .bind(uploadId)
      .first<{ r2_key: string; status: string; uploaded_bytes: number; base_draft_rev: number | null }>()
      .catch(() => null);
    if (cur?.status === 'completed') {
      const committedRev = cur.base_draft_rev !== null && cur.base_draft_rev !== undefined
        ? Number(cur.base_draft_rev) + 1
        : undefined;
      return c.json({ ok: true, draftRev: committedRev, r2Key: cur.r2_key, etag: '', sizeBytes: cur.uploaded_bytes, pageCount: 0 });
    }
    // If mp.complete() was never attempted, roll back to `in_progress`; if it was attempted without confirmed completion,
    // keep the upload & reservation in `aborting` until cron confirms R2 abort and settlement!
    if (!mpCompleted) {
      if (!mpCompleteAttempted && !hasFrozenManifest) {
        await rollbackToInProgress('Multipart completion interrupted before R2 finalize', 409);
        c.header('Retry-After', '2');
        return c.json({ error: 'Multipart completion interrupted; please retry', retryable: true }, 503);
      }
      await c.env.DB.prepare(
        `UPDATE multipart_uploads SET status = 'assembled', claim_token = NULL, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
      )
        .bind(uploadId, claimToken)
        .run()
        .catch(() => {});
      c.header('Retry-After', '2');
      return c.json({ error: 'Multipart completion interrupted during R2 finalize; please retry /complete', retryable: true }, 503);
    }
    // Object IS assembled in R2 — on transient post-complete error, ALWAYS persist objEtag/objSize and
    // transition to `assembled` (even if the earlier best-effort checkpoint write failed!) so the caller
    // can retry `/complete` without re-uploading a multi-hundred-MB file (cron still reclaims if abandoned > 1h)!
    await c.env.DB.prepare(
      `UPDATE multipart_uploads
       SET status = 'assembled',
           claim_token = NULL,
           assembled_etag = COALESCE(NULLIF(?, ''), assembled_etag),
           uploaded_bytes = CASE WHEN ? > 0 THEN ? ELSE uploaded_bytes END,
           updated_at = datetime('now')
       WHERE upload_id = ? AND status = 'completing' AND claim_token = ?`
    )
      .bind(objEtag, objSize, objSize, uploadId, claimToken)
      .run()
      .catch(() => {});
    c.header('Retry-After', '2');
    return c.json({ error: 'Transient error finalizing assembled upload; please retry /complete', retryable: true }, 503);
  }
});

// Resumable Direct-to-R2 Upload: Atomic Abort (exclusive abortDoneToken guards EVERY financial write!)
apiRoutes.delete('/api/v1/uploads/:uploadId', async (c) => {
  const auth = await requireApiAuth(c);
  if (!auth.ok) return auth.response;
  const { session } = auth;

  const uploadId = c.req.param('uploadId');
  const claimToken = `ab_${randomToken(12)}`;
  const abortDoneToken = `ad_${randomToken(12)}`;
  const claimed = await c.env.DB.prepare(
    `UPDATE multipart_uploads
     SET status = 'aborting', claim_token = ?, updated_at = datetime('now')
     WHERE upload_id = ? AND user_id = ? AND status IN ('in_progress', 'assembled')
     RETURNING upload_protocol, r2_key, staging_r2_key, staging_expires_at_ms, reserved_bytes, staging_reserved_bytes, assembled_etag, uploaded_parts_json`
  )
    .bind(claimToken, uploadId, session.userId)
    .first<{
      upload_protocol: string;
      r2_key: string;
      staging_r2_key: string | null;
      staging_expires_at_ms: number | null;
      reserved_bytes: number;
      staging_reserved_bytes: number;
      assembled_etag: string | null;
      uploaded_parts_json: string;
    }>();

  if (!claimed) return c.json({ error: 'Active upload not found' }, 404);

  const doneGuard = `EXISTS (SELECT 1 FROM multipart_uploads WHERE upload_id = ? AND status = 'aborted' AND claim_token = ?)`;

  if (claimed.upload_protocol === 'presign') {
    // Consistent +15-minute settlement grace past presign expiry everywhere; if destination object was already promoted
    // (`assembled_etag` set), reclaim BOTH destination key AND staging key independently!
    const readyAfter = Number(claimed.staging_expires_at_ms ?? Date.now() + 600_000) + 900_000;
    const hasPromotedDest = Boolean(claimed.assembled_etag);
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, staging_reserved_bytes = 0, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
      ).bind(abortDoneToken, uploadId, claimToken),
    ];
    if (hasPromotedDest) {
      const destReadyAfter = claimed.assembled_etag === 'pending' ? Date.now() + 900_000 : 0;
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
           SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
           ON CONFLICT(r2_key) DO UPDATE SET
             user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
             bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
             ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
             token = excluded.token,
             rev = r2_reclaims.rev + 1`
        ).bind(claimed.r2_key, session.userId, claimed.reserved_bytes, destReadyAfter, `rc_${randomToken(12)}`, uploadId, abortDoneToken)
      );
      if (claimed.staging_r2_key && claimed.staging_reserved_bytes > 0) {
        stmts.push(
          c.env.DB.prepare(
            `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
             SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
             ON CONFLICT(r2_key) DO UPDATE SET
               user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
               bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
               ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
               token = excluded.token,
               rev = r2_reclaims.rev + 1`
          ).bind(claimed.staging_r2_key, session.userId, claimed.staging_reserved_bytes, readyAfter, `rc_${randomToken(12)}`, uploadId, abortDoneToken)
        );
      } else if (claimed.staging_reserved_bytes > 0) {
        stmts.push(
          c.env.DB.prepare(
            `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${doneGuard}`
          ).bind(claimed.staging_reserved_bytes, session.userId, uploadId, abortDoneToken)
        );
      }
    } else {
      const totalRes = Number(claimed.reserved_bytes) + Number(claimed.staging_reserved_bytes);
      if (claimed.staging_r2_key && totalRes > 0) {
        stmts.push(
          c.env.DB.prepare(
            `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
             SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
             ON CONFLICT(r2_key) DO UPDATE SET
               user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
               bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
               ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
               token = excluded.token,
               rev = r2_reclaims.rev + 1`
          ).bind(claimed.staging_r2_key, session.userId, totalRes, readyAfter, `rc_${randomToken(12)}`, uploadId, abortDoneToken)
        );
      } else if (totalRes > 0) {
        stmts.push(
          c.env.DB.prepare(
            `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${doneGuard}`
          ).bind(totalRes, session.userId, uploadId, abortDoneToken)
        );
      }
    }
    await c.env.DB.batch(stmts);
    if (hasPromotedDest) {
      await processReclaimEntry(c.env, claimed.r2_key).catch(() => {});
    }
    if (claimed.staging_r2_key) {
      if (Date.now() >= readyAfter) {
        await processReclaimEntry(c.env, claimed.staging_r2_key).catch(() => {});
      } else {
        await dispatchDelayedReclaim(c.env, claimed.staging_r2_key, readyAfter);
      }
    }
    return c.json({ ok: true, aborted: uploadId });
  }

  // Multipart abort: ALWAYS check head(r2_key) FIRST; if completion was ever issued (`uploaded_parts_json != '[]'`),
  // ALWAYS route `reserved_bytes` through a delayed destination `r2_reclaims` (never refund immediately on mp.abort()!)
  const hasFrozenMpManifest = Boolean(claimed.uploaded_parts_json && claimed.uploaded_parts_json !== '[]');
  let abortConfirmed = false;
  let completedExists = false;
  const preHead = await c.env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
  if (preHead) {
    completedExists = true;
  } else if (preHead === null) {
    try {
      const mp = c.env.PDF_BUCKET.resumeMultipartUpload(claimed.r2_key, uploadId);
      await mp.abort();
      abortConfirmed = true;
    } catch (err) {
      const postHead = await c.env.PDF_BUCKET.head(claimed.r2_key).catch(() => undefined);
      if (postHead) {
        completedExists = true;
      } else if (postHead === null && /NoSuchUpload|does not exist|10024|404|not found/i.test(String(err))) {
        abortConfirmed = true;
      }
    }
  }

  if (completedExists || (abortConfirmed && hasFrozenMpManifest)) {
    const destReadyAfter = !completedExists && hasFrozenMpManifest ? Date.now() + 900_000 : 0;
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, updated_at = datetime('now')
         WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
      ).bind(abortDoneToken, uploadId, claimToken),
      c.env.DB.prepare(
        `INSERT INTO r2_reclaims (r2_key, user_id, bytes, ready_after_ms, token)
         SELECT ?, ?, ?, ?, ? WHERE ${doneGuard}
         ON CONFLICT(r2_key) DO UPDATE SET
           user_id = COALESCE(r2_reclaims.user_id, excluded.user_id),
           bytes = CASE WHEN r2_reclaims.bytes = 0 THEN excluded.bytes ELSE r2_reclaims.bytes END,
           ready_after_ms = MAX(r2_reclaims.ready_after_ms, excluded.ready_after_ms),
           token = excluded.token,
           rev = r2_reclaims.rev + 1`
      ).bind(claimed.r2_key, session.userId, claimed.reserved_bytes, destReadyAfter, `rc_${randomToken(12)}`, uploadId, abortDoneToken),
    ]);
    if (destReadyAfter === 0) {
      await processReclaimEntry(c.env, claimed.r2_key).catch(() => {});
    } else {
      await dispatchDelayedReclaim(c.env, claimed.r2_key, destReadyAfter);
    }
    return c.json({ ok: true, aborted: uploadId });
  }

  if (!abortConfirmed) {
    return c.json({ ok: true, aborting: uploadId, message: 'Abort queued for background R2 reconciliation' }, 202);
  }

  const refundStmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE multipart_uploads SET status = 'aborted', claim_token = ?, reserved_bytes = 0, updated_at = datetime('now')
       WHERE upload_id = ? AND status = 'aborting' AND claim_token = ?`
    ).bind(abortDoneToken, uploadId, claimToken),
  ];
  if (claimed.reserved_bytes > 0) {
    refundStmts.push(
      c.env.DB.prepare(
        `UPDATE users SET storage_used_bytes = MAX(0, storage_used_bytes - ?) WHERE id = ? AND ${doneGuard}`
      ).bind(claimed.reserved_bytes, session.userId, uploadId, abortDoneToken)
    );
  }
  await c.env.DB.batch(refundStmts);

  return c.json({ ok: true, aborted: uploadId });
});

// Admin/Service-Token-Only Batch Ingestion Endpoint (capped at 50/req, rejects ID conflicts by default)
apiRoutes.post('/api/v1/ingest/batch', async (c) => {
  const session = await getSession(c);
  const authHdr = c.req.header('authorization') ?? '';
  const hasValidBearer =
    Boolean(c.env.INGEST_API_KEY) &&
    authHdr.startsWith('Bearer ') &&
    constantTimeEqual(authHdr.slice(7).trim(), c.env.INGEST_API_KEY!);

  if (!hasValidBearer && !hasIngestAdminAuth(c, session)) {
    return c.json({ error: 'Forbidden: requires admin role or Bearer INGEST_API_KEY' }, 403);
  }
  if (!hasValidBearer && session && !verifyApiCsrf(c, session)) {
    return c.json({ error: 'Invalid CSRF token or origin' }, 403);
  }

  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  if (!ct.includes('application/json')) {
    return c.json({ error: 'Content-Type must be application/json' }, 415);
  }

  const parsed = await readBoundedJson<{
    allowOverwrite?: boolean;
    papers: {
      id: string;
      title: string;
      abstract: string;
      authors: unknown[];
      ai_models?: unknown;
      primaryCategory: string;
      categories?: string[];
      comments?: string;
      journalRef?: string;
      doi?: string;
      submitterName?: string;
      submittedAt?: string;
      announcedDate?: string;
      hasPdf?: boolean;
      pdfSizeBytes?: number;
      pdfSha256?: string;
    }[];
  }>(c, 524_288);
  if (!parsed.ok) {
    return c.json({ error: parsed.status === 413 ? 'Batch payload too large (max 512 KB)' : 'Invalid JSON' }, parsed.status);
  }
  const body = parsed.data;

  if (!Array.isArray(body.papers) || body.papers.length === 0 || body.papers.length > 50) {
    return c.json({ error: 'papers array required (1..50 per batch)' }, 400);
  }

  const nowIso = new Date().toISOString();
  const validItems = [];
  const rejected: string[] = [];

  for (const p of body.papers) {
    if (
      !p.id ||
      !/^(\d{4}\.\d{4,6}|[a-z-]+\/\d{7})$/i.test(p.id) ||
      !p.title?.trim() ||
      !p.abstract?.trim() ||
      !p.primaryCategory?.trim() ||
      !CATEGORY_MAP.has(p.primaryCategory.trim())
    ) {
      rejected.push(String(p.id ?? 'invalid'));
      continue;
    }
    const cleanCats = (p.categories?.length ? p.categories : [p.primaryCategory.trim()]).filter((cat) =>
      CATEGORY_MAP.has(cat)
    );
    const authorsCheck = validateAuthorsInput(p.authors ?? []);
    const models = validateModels(p.ai_models);
    if (!authorsCheck.ok || !models.ok) {
      rejected.push(String(p.id ?? 'invalid'));
      continue;
    }
    const cleanAuthors = authorsCheck.authors;
    // An explicit model array must not let a retry restore a synthetic first author.
    if (await matchesLegacyByline(p.id.trim(), cleanAuthors[0]?.name, p.comments, p.journalRef)) {
      rejected.push(p.id);
      continue;
    }
    const parsedSubAt = p.submittedAt ? new Date(p.submittedAt) : null;
    const safeSubmittedAt = parsedSubAt && !Number.isNaN(parsedSubAt.getTime()) ? parsedSubAt.toISOString() : nowIso;
    const safeAnnouncedDate =
      p.announcedDate && /^\d{4}-\d{2}-\d{2}$/.test(p.announcedDate.trim())
        ? p.announcedDate.trim()
        : safeSubmittedAt.slice(0, 10);
    let cleanPdfSha256: string | null = null;
    if (p.pdfSha256 !== undefined && p.pdfSha256 !== null && String(p.pdfSha256).trim() !== '') {
      const candidateSha = String(p.pdfSha256).trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(candidateSha)) {
        rejected.push(String(p.id ?? 'invalid'));
        continue;
      }
      cleanPdfSha256 = candidateSha;
    }
    validItems.push({
      id: p.id.trim(),
      title: stripXmlControlChars(p.title).trim().slice(0, 500),
      abstract: stripXmlControlChars(p.abstract).trim().slice(0, 10_000),
      authors: cleanAuthors,
      aiModels: p.ai_models === undefined ? undefined : models.models,
      primaryCategory: p.primaryCategory.trim(),
      categories: cleanCats.length > 0 ? cleanCats : [p.primaryCategory.trim()],
      comments: p.comments ? stripXmlControlChars(p.comments).trim().slice(0, 500) : null,
      journalRef: p.journalRef ? stripXmlControlChars(p.journalRef).trim().slice(0, 300) : null,
      doi: sanitizeDoi(p.doi) || null,
      submitterName: stripXmlControlChars(p.submitterName ?? session?.username ?? 'AI-RXIV Ingest').trim().slice(0, 120),
      submittedAt: safeSubmittedAt,
      announcedDate: safeAnnouncedDate,
      hasPdf: p.hasPdf === true,
      pdfSizeBytes:
        typeof p.pdfSizeBytes === 'number' && Number.isInteger(p.pdfSizeBytes) && p.pdfSizeBytes > 0
          ? p.pdfSizeBytes
          : undefined,
      pdfSha256: cleanPdfSha256,
    });
  }

  const result = await ingestPaperBatch(c.env, validItems, {
    allowOverwrite: body.allowOverwrite === true,
  });
  return c.json({
    ok: true,
    ingested: result.ingested,
    ids: result.ids,
    conflicts: result.conflicts,
    rejected,
  });
});

// Atom 1.0 Query API: GET /api/query (IP rate-limited, sortBy/sortOrder + safe pagination)
apiRoutes.get('/api/query', async (c) => {
  const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
  if (!(await checkRateLimit(c.env.DB, `search_ip:${ip}`, 120, 60))) {
    return c.text('Rate limit exceeded', 429);
  }
  const origin = new URL(c.req.url).origin;
  const searchQuery = c.req.query('search_query') ?? '';
  const idList = c.req.query('id_list') ?? '';
  const start = parseIntParam(c.req.query('start'), 0, 0, 10_000);
  const maxResults = parseIntParam(c.req.query('max_results'), 10, 1, 200);
  const sortBy = c.req.query('sortBy') ?? 'submittedDate';
  const sortOrder = c.req.query('sortOrder') ?? 'descending';

  let order = '-submitted_date';
  if (sortBy === 'lastUpdatedDate') {
    order = sortOrder === 'ascending' ? 'updated_at' : '-updated_at';
  } else if (sortBy === 'announcedDate') {
    order = sortOrder === 'ascending' ? 'announced_date_first' : '-announced_date_first';
  } else if (sortBy === 'relevance') {
    order = '';
  } else {
    order = sortOrder === 'ascending' ? 'submitted_date' : '-submitted_date';
  }

  let papers: PaperRow[] = [];
  let total = 0;

  if (idList.trim()) {
    // Batched 1-to-2 query lookup (eliminates up to 150 N+1 queries / 10,000 history rows per request!)
    // while preserving exact requested order and requested version suffix (`1706.03762v2`)!
    const rawSpecs = idList
      .split(',')
      .map((s) => s.trim().replace(/^(?:ai-rxiv|arXiv):/i, ''))
      .filter(Boolean)
      .slice(0, 50);
    if (rawSpecs.length > 0) {
      const parsedSpecs = rawSpecs.map((spec) => {
        const vm = spec.match(/^(.+)v(\d+)$/i);
        return vm ? { baseId: vm[1], reqVer: Number(vm[2]) } : { baseId: spec, reqVer: null };
      });
      const uniqueIds = Array.from(new Set(parsedSpecs.map((s) => s.baseId)));
      const paperRows = await c.env.DB.prepare(
        `SELECT * FROM papers
         WHERE id IN (SELECT value FROM json_each(?))
           AND status IN ('published', 'withdrawn')`
      )
        .bind(JSON.stringify(uniqueIds))
        .all<PaperRow>();
      const paperMap = new Map<string, PaperRow>();
      for (const p of paperRows.results ?? []) paperMap.set(p.id, p);

      const versionedSpecs = parsedSpecs.filter((s) => s.reqVer !== null && paperMap.has(s.baseId));
      const verMap = new Map<string, { title: string | null; authors_json: string | null; ai_models_json: string; abstract: string | null; comments: string | null; submitted_at: string; primary_category: string | null; categories_json: string | null; doi: string | null; journal_ref: string | null; source_type: string; validation_status: string }>();
      if (versionedSpecs.length > 0) {
        const pairSet = new Map<string, { id: string; v: number }>();
        for (const s of versionedSpecs) {
          pairSet.set(`${s.baseId}#${s.reqVer}`, { id: s.baseId, v: s.reqVer! });
        }
        // Join strictly on exact requested `(paper_id, version)` PK pairs (max 50 rows — NEVER fetches 10,000 history rows!)
        const verRows = await c.env.DB.prepare(
          `SELECT pv.paper_id, pv.version, pv.title, pv.authors_json, pv.ai_models_json, pv.abstract, pv.comments, pv.submitted_at,
                  pv.primary_category, pv.categories_json, pv.doi, pv.journal_ref, pv.source_type, pv.validation_status
           FROM json_each(?) j
           JOIN paper_versions pv
             ON pv.paper_id = json_extract(j.value, '$.id')
            AND pv.version = CAST(json_extract(j.value, '$.v') AS INTEGER)
           WHERE pv.validation_status = 'valid'`
        )
          .bind(JSON.stringify(Array.from(pairSet.values())))
          .all<{
            paper_id: string;
            version: number;
            title: string | null;
            authors_json: string | null;
            ai_models_json: string;
            abstract: string | null;
            comments: string | null;
            submitted_at: string;
            primary_category: string | null;
            categories_json: string | null;
            doi: string | null;
            journal_ref: string | null;
            source_type: string;
            validation_status: string;
          }>();
        for (const v of verRows.results ?? []) {
          verMap.set(`${v.paper_id}#${v.version}`, v);
        }
      }

      const allMatched: PaperRow[] = [];
      for (const s of parsedSpecs) {
        const p = paperMap.get(s.baseId);
        if (!p) continue;
        if (s.reqVer === null) {
          allMatched.push(p);
        } else {
          const v = verMap.get(`${s.baseId}#${s.reqVer}`);
          if (!v) continue;
          const isLatestVer = s.reqVer === p.latest_version;
          allMatched.push({
            ...p,
            latest_version: s.reqVer,
            title: v.title || p.title,
            authors_json: v.authors_json || p.authors_json,
            ai_models_json: v.ai_models_json,
            abstract: v.abstract || p.abstract,
            comments: isLatestVer ? (v.comments ?? p.comments) : v.comments,
            updated_at: v.submitted_at || p.updated_at,
            primary_category: isLatestVer ? (v.primary_category || p.primary_category) : (v.primary_category ?? ''),
            categories_json: isLatestVer ? (v.categories_json || p.categories_json) : (v.categories_json ?? '[]'),
            doi: isLatestVer ? (v.doi ?? p.doi) : v.doi,
            journal_ref: isLatestVer ? (v.journal_ref ?? p.journal_ref) : v.journal_ref,
          });
        }
      }
      total = allMatched.length;
      papers = allMatched.slice(start, start + maxResults);
    }
  } else {
    let field = 'all';
    let q = searchQuery.trim();
    const m = q.match(/^(all|ti|au|model|abs|co|jr|rn|cat):(.+)$/i);
    if (m) {
      const prefixMap: Record<string, string> = {
        all: 'all',
        ti: 'title',
        au: 'author',
        model: 'model',
        abs: 'abstract',
        co: 'comments',
        jr: 'journal_ref',
        rn: 'report_num',
        cat: 'cross_list_category',
      };
      field = prefixMap[m[1].toLowerCase()] ?? 'all';
      q = m[2].trim();
    }
    const res = await searchPapers(c.env.DB, {
      query: q,
      searchtype: field,
      start,
      size: maxResults,
      order,
    });
    papers = res.papers;
    total = res.total;
  }

  const entriesXml = papers
    .map((p) => {
      const authors = parseAuthors(p.authors_json);
      const cats = parseCategories(p.categories_json);
      return `  <entry>
    <id>${escHtml(origin)}/abs/${escHtml(p.id)}v${p.latest_version}</id>
    <updated>${escHtml(p.updated_at)}</updated>
    <published>${escHtml(p.submitted_at)}</published>
    <title>${escHtml(p.title)}</title>
    <summary>${escHtml(p.abstract)}</summary>
${authors.map((a) => `    <author><name>${escHtml(a.name)}</name></author>`).join('\n')}
${parseModels(p.ai_models_json).map((m) => `    <airxiv:ai_model xmlns:airxiv="https://ai-rxiv.com/schemas/atom">${escHtml(m)}</airxiv:ai_model>`).join('\n')}
${p.comments ? `    <airxiv:comment xmlns:airxiv="https://ai-rxiv.com/schemas/atom">${escHtml(p.comments)}</airxiv:comment>` : ''}
${p.journal_ref ? `    <airxiv:journal_ref xmlns:airxiv="https://ai-rxiv.com/schemas/atom">${escHtml(p.journal_ref)}</airxiv:journal_ref>` : ''}
    <link href="${escHtml(origin)}/abs/${escHtml(p.id)}v${p.latest_version}" rel="alternate" type="text/html"/>
    <link title="pdf" href="${escHtml(origin)}/pdf/${escHtml(p.id)}v${p.latest_version}" rel="related" type="application/pdf"/>
    <airxiv:primary_category xmlns:airxiv="https://ai-rxiv.com/schemas/atom" term="${escHtml(p.primary_category)}" scheme="https://ai-rxiv.com/schemas/atom"/>
${cats.map((cat) => `    <category term="${escHtml(cat)}" scheme="https://ai-rxiv.com/schemas/atom"/>`).join('\n')}
  </entry>`;
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
  <link href="${escHtml(c.req.url)}" rel="self" type="application/atom+xml"/>
  <title type="html">AI-RXIV Query: ${escHtml(searchQuery || idList)}</title>
  <id>${escHtml(origin)}/api/query</id>
  <updated>${new Date().toISOString()}</updated>
  <opensearch:totalResults>${total}</opensearch:totalResults>
  <opensearch:startIndex>${start}</opensearch:startIndex>
  <opensearch:itemsPerPage>${maxResults}</opensearch:itemsPerPage>
${entriesXml}
</feed>`;

  return new Response(xml, {
    headers: { 'Content-Type': 'application/atom+xml; charset=utf-8' },
  });
});

// OAI-PMH 2.0 Repository Harvesting Endpoint: GET & POST /oai2
// Spec-compliant whole-second responseDate, echoed request attributes, POST form support,
// indexed `oai_datestamp`, published/withdrawn/rejected visibility (NEVER `pending`), and persistent `status="deleted"`!
const handleOaiRequest = async (c: Context<{ Bindings: Env }>) => {
  const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
  if (!(await checkRateLimit(c.env.DB, `oai_ip:${ip}`, 120, 60))) {
    return c.text('Rate limit exceeded', 429);
  }

  let rawParams: Record<string, string> = {};
  if (c.req.method === 'POST') {
    const parsedForm = await readBoundedForm(c, 8192);
    if (!parsedForm.ok) return c.text('Request body too large', 413);
    rawParams = parsedForm.data;
  } else {
    const sp = new URL(c.req.url).searchParams;
    sp.forEach((v, k) => {
      if (!(k in rawParams)) rawParams[k] = v;
    });
  }

  const verb = (rawParams.verb ?? '').trim();
  const origin = new URL(c.req.url).origin;
  // OAI-PMH 2.0 requires whole-second UTC ISO8601 `YYYY-MM-DDThh:mm:ssZ` (NO fractional seconds!)
  const nowWholeSec = new Date().toISOString().slice(0, 19) + 'Z';

  const renderOaiHeader = (p: PaperRow) => {
    const isDeleted = p.status === 'withdrawn' || p.status === 'rejected';
    // Emit the exact persisted `oai_datestamp` used by SQL `from`/`until`, `ORDER BY`, and `resumptionToken`!
    const datestamp = p.oai_datestamp;
    const cats = parseCategories(p.categories_json);
    const setSpecs = new Set<string>();
    const allCats = cats.length > 0 ? cats : [p.primary_category];
    for (const cat of allCats) {
      const meta = CATEGORY_MAP.get(cat);
      if (meta?.archive) setSpecs.add(meta.archive);
      setSpecs.add(cat);
    }
    const setsXml = Array.from(setSpecs)
      .map((s) => `        <setSpec>${escHtml(s)}</setSpec>`)
      .join('\n');
    return `      <header${isDeleted ? ' status="deleted"' : ''}>
        <identifier>oai:ai-rxiv.com:${escHtml(p.id)}</identifier>
        <datestamp>${escHtml(datestamp)}</datestamp>
${setsXml}
      </header>`;
  };

  let bodyXml = '';
  let isBadVerbOrArg = false;

  if (!verb) {
    isBadVerbOrArg = true;
    bodyXml = `<error code="badVerb">Missing OAI verb parameter</error>`;
  } else if (verb === 'Identify') {
    bodyXml = `<Identify>
    <repositoryName>AI-RXIV e-Print Archive</repositoryName>
    <baseURL>${escHtml(origin)}/oai2</baseURL>
    <protocolVersion>2.0</protocolVersion>
    <adminEmail>support@ai-rxiv.com</adminEmail>
    <earliestDatestamp>1991-08-14</earliestDatestamp>
    <deletedRecord>persistent</deletedRecord>
    <granularity>YYYY-MM-DD</granularity>
  </Identify>`;
  } else if (verb === 'ListMetadataFormats') {
    const rawIdent = (rawParams.identifier ?? '').trim();
    if (rawIdent) {
      const identifier = rawIdent.replace(/^oai:(?:ai-rxiv\.org|arXiv\.org):/i, '').trim();
      const exists = identifier
        ? await c.env.DB.prepare(
            `SELECT 1 AS ok FROM papers WHERE id = ? AND status IN ('published', 'withdrawn', 'rejected') LIMIT 1`
          )
            .bind(identifier)
            .first<{ ok: number }>()
        : null;
      if (!exists) {
        bodyXml = `<error code="idDoesNotExist">No matching identifier</error>`;
      }
    }
    if (!bodyXml) {
      bodyXml = `<ListMetadataFormats>
    <metadataFormat>
      <metadataPrefix>oai_dc</metadataPrefix>
      <schema>http://www.openarchives.org/OAI/2.0/oai_dc.xsd</schema>
      <metadataNamespace>http://www.openarchives.org/OAI/2.0/oai_dc/</metadataNamespace>
    </metadataFormat>
  </ListMetadataFormats>`;
    }
  } else if (verb === 'ListSets') {
    const setEntries: string[] = [];
    const seenSpecs = new Set<string>();
    for (const g of ARXIV_GROUPS) {
      for (const a of g.archives) {
        if (!seenSpecs.has(a.id)) {
          seenSpecs.add(a.id);
          setEntries.push(`    <set><setSpec>${escHtml(a.id)}</setSpec><setName>${escHtml(a.name)}</setName></set>`);
        }
        for (const cat of a.categories) {
          if (!seenSpecs.has(cat.id)) {
            seenSpecs.add(cat.id);
            setEntries.push(`    <set><setSpec>${escHtml(cat.id)}</setSpec><setName>${escHtml(cat.name)}</setName></set>`);
          }
        }
      }
    }
    bodyXml = `<ListSets>\n${setEntries.join('\n')}\n  </ListSets>`;
  } else if (verb === 'GetRecord') {
    const rawIdent = (rawParams.identifier ?? '').trim();
    const metadataPrefix = (rawParams.metadataPrefix ?? '').trim();
    if (!rawIdent || !metadataPrefix) {
      isBadVerbOrArg = true;
      bodyXml = `<error code="badArgument">Missing required identifier or metadataPrefix parameter</error>`;
    } else if (metadataPrefix !== 'oai_dc') {
      bodyXml = `<error code="cannotDisseminateFormat">Only metadataPrefix=oai_dc is supported</error>`;
    } else {
      const identifier = rawIdent.replace(/^oai:(?:ai-rxiv\.org|arXiv\.org):/i, '').trim();
      const p = identifier
        ? await c.env.DB.prepare(
            `SELECT * FROM papers WHERE id = ? AND status IN ('published', 'withdrawn', 'rejected')`
          )
            .bind(identifier)
            .first<PaperRow>()
        : null;
      if (!p) {
        bodyXml = `<error code="idDoesNotExist">No matching identifier</error>`;
      } else {
        const isDeleted = p.status === 'withdrawn' || p.status === 'rejected';
        const authors = parseAuthors(p.authors_json);
        bodyXml = `<GetRecord>
    <record>
${renderOaiHeader(p)}${
          isDeleted
            ? ''
            : `
      <metadata>
        <oai_dc:dc xmlns:oai_dc="http://www.openarchives.org/OAI/2.0/oai_dc/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.openarchives.org/OAI/2.0/oai_dc/ http://www.openarchives.org/OAI/2.0/oai_dc.xsd">
          <dc:title>${escHtml(p.title)}</dc:title>
${authors.map((a) => `          <dc:creator>${escHtml(a.name)}</dc:creator>`).join('\n')}
          <dc:description>${escHtml(p.abstract)}</dc:description>
          <dc:date>${escHtml(p.submitted_at.slice(0, 10))}</dc:date>
          <dc:identifier>${escHtml(origin)}/abs/${escHtml(p.id)}</dc:identifier>
        </oai_dc:dc>
      </metadata>`
        }
    </record>
  </GetRecord>`;
      }
    }
  } else if (verb === 'ListRecords' || verb === 'ListIdentifiers') {
    const pageSize = parseIntParam(rawParams.pageSize, 50, 1, 100);
    const token = rawParams.resumptionToken ?? '';
    const metadataPrefix = (rawParams.metadataPrefix ?? '').trim();
    let set = rawParams.set ?? '';
    let from = rawParams.from ?? '';
    let until = rawParams.until ?? '';
    let afterDate = '';
    let afterId = '';

    const isValidOaiDay = (d: string): boolean => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
      const parsed = new Date(`${d}T00:00:00Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
    };
    if (token) {
      if (rawParams.metadataPrefix || rawParams.set || rawParams.from || rawParams.until) {
        isBadVerbOrArg = true;
        bodyXml = `<error code="badArgument">resumptionToken is an exclusive argument</error>`;
      } else {
        try {
          const decoded = JSON.parse(atob(token)) as Record<string, unknown>;
          if (
            !decoded ||
            typeof decoded !== 'object' ||
            Array.isArray(decoded) ||
            (decoded.verb !== undefined && decoded.verb !== verb) ||
            typeof decoded.afterDate !== 'string' ||
            !decoded.afterDate ||
            typeof decoded.afterId !== 'string' ||
            !decoded.afterId ||
            (decoded.set !== undefined && typeof decoded.set !== 'string') ||
            (decoded.from !== undefined && (typeof decoded.from !== 'string' || (decoded.from !== '' && !isValidOaiDay(decoded.from)))) ||
            (decoded.until !== undefined && (typeof decoded.until !== 'string' || (decoded.until !== '' && !isValidOaiDay(decoded.until))))
          ) {
            bodyXml = `<error code="badResumptionToken">Malformed resumptionToken</error>`;
          } else {
            set = decoded.set ?? '';
            from = decoded.from ?? '';
            until = decoded.until ?? '';
            afterDate = decoded.afterDate;
            afterId = decoded.afterId;
          }
        } catch {
          bodyXml = `<error code="badResumptionToken">Malformed resumptionToken</error>`;
        }
      }
    } else if (!metadataPrefix) {
      isBadVerbOrArg = true;
      bodyXml = `<error code="badArgument">Missing required metadataPrefix parameter</error>`;
    } else if (metadataPrefix !== 'oai_dc') {
      bodyXml = `<error code="cannotDisseminateFormat">Only metadataPrefix=oai_dc is supported</error>`;
    } else if ((from && !isValidOaiDay(from)) || (until && !isValidOaiDay(until))) {
      isBadVerbOrArg = true;
      bodyXml = `<error code="badArgument">Invalid from/until datestamp (day granularity YYYY-MM-DD required)</error>`;
    } else if (from && until && from > until) {
      isBadVerbOrArg = true;
      bodyXml = `<error code="badArgument">from datestamp cannot be later than until datestamp</error>`;
    }

    if (!bodyXml && set && !ARCHIVE_MAP.has(set) && !CATEGORY_MAP.has(set)) {
      bodyXml = `<error code="noRecordsMatch">Unknown setSpec</error>`;
    }

    if (!bodyXml) {
      let rows: D1Result<PaperRow & { set_oai_datestamp?: string }>;
      if (set) {
        // Drive set-filtered OAI directly from O(log N) indexed `paper_set_index(set_spec, oai_datestamp, paper_id)`
        // and emit resumptionToken strictly from `s.oai_datestamp` (exact ordering column)!
        const setWhere: string[] = [`s.set_spec = ?`, `p.status IN ('published', 'withdrawn', 'rejected')`];
        const setBinds: unknown[] = [set];
        if (from && /^\d{4}-\d{2}-\d{2}/.test(from)) {
          setWhere.push(`s.oai_datestamp >= ?`);
          setBinds.push(from.slice(0, 10));
        }
        if (until && /^\d{4}-\d{2}-\d{2}/.test(until)) {
          setWhere.push(`s.oai_datestamp <= ?`);
          setBinds.push(until.slice(0, 10));
        }
        if (afterId) {
          setWhere.push(`(s.oai_datestamp, s.paper_id) > (?, ?)`);
          setBinds.push(afterDate, afterId);
        }
        rows = await c.env.DB.prepare(
          `SELECT p.*, s.oai_datestamp AS set_oai_datestamp FROM paper_set_index s
           CROSS JOIN papers p ON p.id = s.paper_id
           WHERE ${setWhere.join(' AND ')}
           ORDER BY s.oai_datestamp ASC, s.paper_id ASC
           LIMIT ?`
        )
          .bind(...setBinds, pageSize + 1)
          .all<PaperRow & { set_oai_datestamp?: string }>();
      } else {
        const where: string[] = [`p.status IN ('published', 'withdrawn', 'rejected')`];
        const binds: unknown[] = [];
        if (from && /^\d{4}-\d{2}-\d{2}/.test(from)) {
          where.push(`p.oai_datestamp >= ?`);
          binds.push(from.slice(0, 10));
        }
        if (until && /^\d{4}-\d{2}-\d{2}/.test(until)) {
          where.push(`p.oai_datestamp <= ?`);
          binds.push(until.slice(0, 10));
        }
        if (afterId) {
          where.push(`(p.oai_datestamp, p.id) > (?, ?)`);
          binds.push(afterDate, afterId);
        }
        rows = await c.env.DB.prepare(
          `SELECT p.* FROM papers p WHERE ${where.join(' AND ')} ORDER BY p.oai_datestamp ASC, p.id ASC LIMIT ?`
        )
          .bind(...binds, pageSize + 1)
          .all<PaperRow & { set_oai_datestamp?: string }>();
      }

      const fetched = rows.results ?? [];
      const hasMore = fetched.length > pageSize;
      const items = hasMore ? fetched.slice(0, pageSize) : fetched;
      const last = items[items.length - 1];
      // Encode the EXACT SQL ordering tuple `(oai_datestamp, paper_id)` verbatim (using s.oai_datestamp in set mode)!
      const nextToken =
        hasMore && last
          ? btoa(JSON.stringify({ verb, set, from, until, afterDate: last.set_oai_datestamp ?? last.oai_datestamp ?? '', afterId: last.id }))
          : '';
      // Per OAI-PMH 2.0 §3.5: emit empty `<resumptionToken/>` on the final page of an incomplete list!
      const resumptionXml = nextToken
        ? `    <resumptionToken>${escHtml(nextToken)}</resumptionToken>\n`
        : token
          ? `    <resumptionToken/>\n`
          : '';

      if (items.length === 0) {
        bodyXml = `<error code="noRecordsMatch">No matching records</error>`;
      } else if (verb === 'ListIdentifiers') {
        const hdrs = items.map((p) => renderOaiHeader(p)).join('\n');
        bodyXml = `<ListIdentifiers>\n${hdrs}\n${resumptionXml}  </ListIdentifiers>`;
      } else {
        const recs = items
          .map((p) => {
            const isDeleted = p.status === 'withdrawn' || p.status === 'rejected';
            const authors = parseAuthors(p.authors_json);
            return `    <record>
${renderOaiHeader(p)}${
              isDeleted
                ? ''
                : `
      <metadata>
        <oai_dc:dc xmlns:oai_dc="http://www.openarchives.org/OAI/2.0/oai_dc/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.openarchives.org/OAI/2.0/oai_dc/ http://www.openarchives.org/OAI/2.0/oai_dc.xsd">
          <dc:title>${escHtml(p.title)}</dc:title>
${authors.map((a) => `          <dc:creator>${escHtml(a.name)}</dc:creator>`).join('\n')}
          <dc:description>${escHtml(p.abstract)}</dc:description>
          <dc:date>${escHtml(p.submitted_at.slice(0, 10))}</dc:date>
          <dc:identifier>${escHtml(origin)}/abs/${escHtml(p.id)}</dc:identifier>
        </oai_dc:dc>
      </metadata>`
            }
    </record>`;
          })
          .join('\n');
        bodyXml = `<ListRecords>\n${recs}\n${resumptionXml}  </ListRecords>`;
      }
    }
  } else {
    isBadVerbOrArg = true;
    bodyXml = `<error code="badVerb">Illegal OAI verb: ${escHtml(verb)}</error>`;
  }

  // Per OAI-PMH 2.0 §3.2: omit attributes on <request> ONLY for badVerb/badArgument; echo valid params otherwise!
  const allowedReqKeys = ['verb', 'identifier', 'metadataPrefix', 'from', 'until', 'set', 'resumptionToken'];
  const reqAttrs = isBadVerbOrArg
    ? ''
    : allowedReqKeys
        .filter((k) => Boolean(rawParams[k]))
        .map((k) => ` ${k}="${escHtml(rawParams[k])}"`)
        .join('');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.openarchives.org/OAI/2.0/ http://www.openarchives.org/OAI/2.0/OAI-PMH.xsd">
  <responseDate>${nowWholeSec}</responseDate>
  <request${reqAttrs}>${escHtml(origin)}/oai2</request>
  ${bodyXml}
</OAI-PMH>`;

  return new Response(xml, {
    headers: { 'Content-Type': 'text/xml; charset=utf-8' },
  });
};

apiRoutes.get('/oai2', handleOaiRequest);
apiRoutes.post('/oai2', handleOaiRequest);
