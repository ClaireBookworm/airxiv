import { parseModels, validateModels } from '../lib/models';
import { Hono } from 'hono';
import type { Env, PaperRow, SubmissionRow, UserRow } from '../types';
import { checkRateLimit, constantTimeEqual, getSession, randomToken, readBoundedForm } from '../lib/auth';
import { applyPdfValidationResult, claimValidationJob, publishSubmission, releaseValidationJobRetry, validatePaperVersionInR2 } from '../db/papers';
import { CATEGORY_MAP } from '../lib/taxonomy';
import { generateAcademicPdf } from '../lib/pdf-gen';
import { immutableUploadKey, sha256Hex, validatePdfInR2 } from '../lib/storage';
import { formatShortDate, parseAuthors, sanitizeDoi, sanitizeLicenseUri, stripXmlControlChars, validateAuthorsInput } from '../lib/format';
import { sendSubmissionReceiptEmail } from '../lib/email';
import { renderStartSubmissionPage, renderSubmitWizardPage } from '../templates/submit';

export const submitRoutes = new Hono<{ Bindings: Env }>();

const MAX_ACTIVE_DRAFTS_PER_USER = 25;

// GET /submit: STRICTLY READ-ONLY (zero DB writes on GET!)
// Lists unfinished drafts alongside "Start New Submission" so existing drafts never trap authors.
submitRoutes.get('/submit', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login?next=/submit');

  if (c.env.REQUIRE_EMAIL_VERIFICATION === 'true' && !session.emailVerified) {
    return c.redirect('/user?verify_required=1');
  }

  const draftsRes = await c.env.DB.prepare(
    `SELECT id, title, primary_category, status, updated_at
     FROM submissions
     WHERE user_id = ? AND status NOT IN ('published', 'publishing', 'withdrawn')
     ORDER BY updated_at DESC
     LIMIT 25`
  )
    .bind(session.userId)
    .all<{ id: string; title: string; primary_category: string; status: string; updated_at: string }>();

  return c.html(renderStartSubmissionPage({ session, drafts: draftsRes.results ?? [] }));
});

// State-changing draft creation requires POST + CSRF! (GET redirects safely to /submit)
submitRoutes.get('/submit/new', (c) => c.redirect('/submit'));

submitRoutes.post('/submit/new', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login?next=/submit');

  if (c.env.REQUIRE_EMAIL_VERIFICATION === 'true' && !session.emailVerified) {
    return c.redirect('/user?verify_required=1');
  }

  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }

  const user = await c.env.DB.prepare(`SELECT default_category FROM users WHERE id = ?`)
    .bind(session.userId)
    .first<{ default_category: string }>();

  const id = `sub_${randomToken(10)}`;
  const inserted = await c.env.DB.prepare(
    `INSERT INTO submissions (id, user_id, status, primary_category)
     SELECT ?, ?, 'draft', ?
     WHERE (SELECT COUNT(*) FROM submissions WHERE user_id = ? AND status IN ('draft', 'files_uploaded')) < ?
     RETURNING id`
  )
    .bind(id, session.userId, user?.default_category || 'cs.AI', session.userId, MAX_ACTIVE_DRAFTS_PER_USER)
    .first<{ id: string }>();

  if (!inserted) {
    return c.text(`Maximum of ${MAX_ACTIVE_DRAFTS_PER_USER} active drafts reached. Please publish or complete an existing draft first.`, 429);
  }

  return c.redirect(`/submit/${id}`);
});

// Start a replacement submission (v2, v3, ...) for an existing owned paper
submitRoutes.post('/submit/replace/:paperId{.+}', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }

  const paperId = c.req.param('paperId');
  const paper = await c.env.DB.prepare(
    `SELECT * FROM papers WHERE id = ? AND submitter_user_id = ? AND status IN ('published', 'rejected')`
  )
    .bind(paperId, session.userId)
    .first<PaperRow>();

  if (!paper) return c.text('Paper not found, withdrawn, or not owned by your account', 404);

  const id = `sub_${randomToken(10)}`;
  const allCats: string[] = (() => {
    try {
      return JSON.parse(paper.categories_json);
    } catch {
      return [];
    }
  })();
  const crossCats = allCats.filter((cat) => cat !== paper.primary_category);

  const inserted = await c.env.DB.prepare(
    `INSERT INTO submissions (
      id, user_id, status, target_paper_id, target_base_version, primary_category, cross_categories_json,
      title, authors_json, ai_models_json, abstract, comments, report_no, journal_ref, doi, msc_class, acm_class, license_uri
    )
    SELECT ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM submissions WHERE user_id = ? AND status IN ('draft', 'files_uploaded')) < ?
    RETURNING id`
  )
    .bind(
      id,
      session.userId,
      paper.id,
      paper.latest_version,
      paper.primary_category,
      JSON.stringify(crossCats),
      paper.title,
      paper.authors_json,
      paper.ai_models_json,
      paper.abstract,
      paper.comments ?? '',
      paper.report_no ?? '',
      paper.journal_ref ?? '',
      paper.doi ?? '',
      paper.msc_class ?? '',
      paper.acm_class ?? '',
      paper.license_uri,
      session.userId,
      MAX_ACTIVE_DRAFTS_PER_USER
    )
    .first<{ id: string }>();

  if (!inserted) {
    return c.text(`Maximum of ${MAX_ACTIVE_DRAFTS_PER_USER} active drafts reached.`, 429);
  }

  return c.redirect(`/submit/${id}`);
});

submitRoutes.get('/submit/:id', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect(`/login?next=/submit/${encodeURIComponent(c.req.param('id'))}`);

  const id = c.req.param('id');
  const submission = await c.env.DB.prepare(
    `SELECT * FROM submissions WHERE id = ? AND user_id = ?`
  )
    .bind(id, session.userId)
    .first<SubmissionRow>();

  if (!submission) return c.text('Submission not found', 404);
  if (submission.status === 'published' && submission.paper_id) {
    return c.redirect(`/abs/${submission.paper_id}`);
  }

  const presignEnabled = Boolean(c.env.R2_ACCESS_KEY_ID && c.env.R2_SECRET_ACCESS_KEY && c.env.R2_ENDPOINT);
  return c.html(renderSubmitWizardPage({ submission, session, presignEnabled }));
});

submitRoutes.post('/submit/:id/publish', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');

  if (c.env.REQUIRE_EMAIL_VERIFICATION === 'true' && !session.emailVerified) {
    return c.redirect('/user?verify_required=1');
  }

  const id = c.req.param('id');
  const submission = await c.env.DB.prepare(
    `SELECT * FROM submissions WHERE id = ? AND user_id = ?`
  )
    .bind(id, session.userId)
    .first<SubmissionRow>();

  if (!submission) return c.text('Submission not found', 404);
  if (submission.status === 'published' && submission.paper_id) {
    return c.redirect(`/abs/${submission.paper_id}`);
  }

  const parsedBody = await readBoundedForm(c, 131_072);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }

  const action = String(body.action ?? 'publish');
  const submittedRevRaw = body.draft_rev ? Number.parseInt(String(body.draft_rev), 10) : NaN;
  const postedDraftRev = Number.isInteger(submittedRevRaw) && submittedRevRaw > 0 ? submittedRevRaw : null;
  const primaryCategory = stripXmlControlChars(body.primary_category ?? 'cs.AI').trim().slice(0, 32);
  const crossCategories = stripXmlControlChars(body.cross_categories ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 10);
  const modelNames = body.ai_models === undefined
    ? parseModels(submission.ai_models_json)
    : body.ai_models.split(',').map((name) => name.trim()).filter(Boolean);
  const modelsCheck = validateModels(modelNames);
  const aiModelsJson = JSON.stringify(modelsCheck.ok ? modelsCheck.models : modelNames);
  const rawTitle = stripXmlControlChars(body.title ?? '').trim();
  const rawAbstract = stripXmlControlChars(body.abstract ?? '').trim();
  // Parse structured indexed author rows (`author_name_i`, `author_affiliation_i`, `author_orcid_i`) first
  // so names containing commas, per-author affiliations, and ORCIDs are preserved independently!
  // On Save Draft (`action === 'save'`), preserve partially-entered author rows (affiliation/ORCID without name);
  // require complete author names on publish!
  const rawAuthorItems: Array<{ name: string; affiliation?: string; orcid?: string }> = [];
  let authorCountError: string | null = null;
  if (body.author_count !== undefined) {
    const declaredCount = Number.parseInt(String(body.author_count), 10);
    if (!Number.isInteger(declaredCount) || declaredCount < 0) {
      authorCountError = 'Invalid author count submitted.';
    } else if (declaredCount > 100) {
      authorCountError = 'At most 100 authors are supported per paper.';
    } else {
      for (let i = 0; i < declaredCount; i++) {
        const name = stripXmlControlChars(body[`author_name_${i}`] ?? '').trim();
        const affiliation = stripXmlControlChars(body[`author_affiliation_${i}`] ?? '').trim();
        const orcid = stripXmlControlChars(body[`author_orcid_${i}`] ?? '').trim();
        if (!name && !affiliation && !orcid) continue;
        rawAuthorItems.push({
          name,
          ...(affiliation ? { affiliation } : {}),
          ...(orcid ? { orcid } : {}),
        });
      }
    }
  } else {
    const rawAuthorsStr = stripXmlControlChars(body.authors ?? '').trim();
    const existingParsedAuthors = parseAuthors(submission.authors_json);
    const storedBaselineAuthorsText = existingParsedAuthors.map((a) => a.name).join(', ');
    if (existingParsedAuthors.length > 0 && rawAuthorsStr === storedBaselineAuthorsText) {
      rawAuthorItems.push(...existingParsedAuthors);
    } else {
      for (const name of rawAuthorsStr.split(',').map((s) => s.trim()).filter(Boolean)) {
        rawAuthorItems.push({ name });
      }
    }
  }
  const comments = stripXmlControlChars(body.comments ?? '').trim().slice(0, 500);
  const reportNo = stripXmlControlChars(body.report_no ?? '').trim().slice(0, 200);
  const journalRef = stripXmlControlChars(body.journal_ref ?? '').trim().slice(0, 300);
  // Preserve existing replacement/draft DOI whenever the browser form omits the `doi` control!
  const doi = body.doi !== undefined ? sanitizeDoi(body.doi) : (submission.doi ?? '');
  const licenseUri = sanitizeLicenseUri(body.license_uri);
  const policyAccepted = body.policy_accepted === '1' ? 1 : 0;
  const authorCertified = policyAccepted;
  const presignEnabled = Boolean(c.env.R2_ACCESS_KEY_ID && c.env.R2_SECRET_ACCESS_KEY && c.env.R2_ENDPOINT);

  // Build merged draft preserving the POSTED draft_rev on ordinary validation errors so a stale tab
  // can NEVER silently adopt a newer tab's draft_rev!
  const buildMergedDraft = (revToRender: number, authorsList: Array<{ name: string; affiliation?: string; orcid?: string }>): SubmissionRow => ({
    ...submission,
    draft_rev: revToRender,
    primary_category: primaryCategory,
    cross_categories_json: JSON.stringify(crossCategories),
    title: rawTitle,
    authors_json: JSON.stringify(authorsList),
    ai_models_json: aiModelsJson,
    abstract: rawAbstract,
    comments,
    report_no: reportNo,
    journal_ref: journalRef,
    doi,
    license_uri: licenseUri,
    policy_accepted: policyAccepted,
    author_certified: authorCertified,
  });

  // Require a valid client-observed draft_rev for every POST to an existing draft (prevents stale-edit bypass on missing draft_rev!)
  if (postedDraftRev === null || postedDraftRev !== Number(submission.draft_rev)) {
    return c.html(
      renderSubmitWizardPage({
        submission: buildMergedDraft(Number(submission.draft_rev), rawAuthorItems),
        session,
        presignEnabled,
        error: postedDraftRev === null
          ? 'Missing or invalid draft revision token. Your typed fields were preserved — please review and submit again.'
          : 'This draft was updated in another tab or by a file upload. Your typed fields were preserved — please review and submit again.',
      }),
      409
    );
  }

  // Explicitly reject over-length title/abstract instead of silently truncating!
  const safeRev = postedDraftRev;
  if (rawTitle.length > 500) {
    return c.html(
      renderSubmitWizardPage({
        submission: buildMergedDraft(safeRev, rawAuthorItems),
        session,
        presignEnabled,
        error: `Title is ${rawTitle.length} characters (maximum is 500). Please shorten it before saving or publishing.`,
      }),
      400
    );
  }
  if (rawAbstract.length > 10_000) {
    return c.html(
      renderSubmitWizardPage({
        submission: buildMergedDraft(safeRev, rawAuthorItems),
        session,
        presignEnabled,
        error: `Abstract is ${rawAbstract.length} characters (maximum is 10,000). Please shorten it before saving or publishing.`,
      }),
      400
    );
  }
  const title = rawTitle;
  const abstract = rawAbstract;

  // On Save Draft, allow partially-entered author rows (affiliation/ORCID before name); on Publish, require full validation!
  const authorsCheck = authorCountError
    ? ({ ok: false, error: authorCountError } as const)
    : action === 'save'
      ? ({
          ok: true,
          authors: rawAuthorItems.map((a) => ({
            name: a.name.slice(0, 160),
            ...(a.affiliation ? { affiliation: a.affiliation.slice(0, 200) } : {}),
            ...(a.orcid ? { orcid: a.orcid.slice(0, 64) } : {}),
          })),
        } as const)
      : validateAuthorsInput(rawAuthorItems);
  const authors = authorsCheck.ok ? authorsCheck.authors : [];

  const metadataError = !modelsCheck.ok ? modelsCheck.error : !authorsCheck.ok ? authorsCheck.error : null;
  if (metadataError) {
    return c.html(
      renderSubmitWizardPage({
        submission: buildMergedDraft(safeRev, rawAuthorItems),
        session,
        presignEnabled,
        error: metadataError,
      }),
      400
    );
  }

  if (action === 'save') {
    const expectedSaveRev = safeRev;

    const saved = await c.env.DB.prepare(
      `UPDATE submissions
       SET primary_category = ?, cross_categories_json = ?, title = ?, authors_json = ?, ai_models_json = ?,
           abstract = ?, comments = ?, report_no = ?, journal_ref = ?, doi = ?, license_uri = ?,
           policy_accepted = ?, author_certified = ?, draft_rev = draft_rev + 1, updated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND status IN ('draft', 'files_uploaded') AND draft_rev = ?
       RETURNING *`
    )
      .bind(
        primaryCategory,
        JSON.stringify(crossCategories),
        title,
        JSON.stringify(authors),
        aiModelsJson,
        abstract,
        comments,
        reportNo,
        journalRef,
        doi,
        licenseUri,
        policyAccepted,
        authorCertified,
        id,
        session.userId,
        expectedSaveRev
      )
      .first<SubmissionRow>();

    if (!saved) {
      const fresh = (await c.env.DB.prepare(`SELECT * FROM submissions WHERE id = ?`).bind(id).first<SubmissionRow>()) ?? submission;
      const mergedSub: SubmissionRow = {
        ...fresh,
        primary_category: primaryCategory,
        cross_categories_json: JSON.stringify(crossCategories),
        title,
        authors_json: JSON.stringify(authors),
        ai_models_json: aiModelsJson,
        abstract,
        comments,
        report_no: reportNo,
        journal_ref: journalRef,
        doi,
        license_uri: licenseUri,
        policy_accepted: policyAccepted,
        author_certified: authorCertified,
      };
      return c.html(
        renderSubmitWizardPage({
          submission: mergedSub,
          session,
          presignEnabled,
          error: 'This draft was updated in another tab or by a file upload. Your typed fields were preserved — please click Save Draft again.',
        }),
        409
      );
    }

    return c.html(
      renderSubmitWizardPage({
        submission: saved,
        session,
        presignEnabled,
        notice: 'Submission draft saved.',
      })
    );
  }

  // Enforce publish rate limit on browser publish path too (preserving posted fields on 429!)
  if (!(await checkRateLimit(c.env.DB, `publish:${session.userId}`, 60, 60))) {
    return c.html(
      renderSubmitWizardPage({
        submission: buildMergedDraft(safeRev, authors),
        session,
        presignEnabled,
        error: 'Publish rate limit exceeded. Please wait a moment and try again.',
      }),
      429
    );
  }

  const updated: SubmissionRow = {
    ...submission,
    primary_category: primaryCategory,
    cross_categories_json: JSON.stringify(crossCategories),
    title,
    authors_json: JSON.stringify(authors),
    ai_models_json: aiModelsJson,
    abstract,
    comments,
    report_no: reportNo,
    journal_ref: journalRef,
    doi,
    license_uri: licenseUri,
    policy_accepted: policyAccepted,
    author_certified: authorCertified,
  };

  if (action !== 'publish') {
    return c.html(
      renderSubmitWizardPage({
        submission: updated,
        session,
        presignEnabled,
        error: 'Unknown submission action.',
      }),
      400
    );
  }

  if (!policyAccepted) {
    return c.html(
      renderSubmitWizardPage({
        submission: updated,
        session,
        presignEnabled,
        error: 'You must certify authorship and accept the AI-RXIV distribution license before publishing.',
      }),
      400
    );
  }

  if (!CATEGORY_MAP.has(primaryCategory) || crossCategories.some((cat) => !CATEGORY_MAP.has(cat))) {
    return c.html(
      renderSubmitWizardPage({
        submission: updated,
        session,
        presignEnabled,
        error: 'Primary and cross-list categories must be valid AI-RXIV taxonomy codes (e.g. cs.AI, cs.CL, hep-th).',
      }),
      400
    );
  }

  if (!title || !abstract || authors.length === 0) {
    return c.html(
      renderSubmitWizardPage({
        submission: updated,
        session,
        presignEnabled,
        error: 'Title, at least one author, and abstract are required to publish.',
      }),
      400
    );
  }

  // Require real PDF upload in production! Allow synthetic fallback ONLY when ALLOW_DEMO_SEED === 'true' or target_paper_id replacement.
  if (!updated.pdf_r2_key && !updated.target_paper_id) {
    if (c.env.ALLOW_DEMO_SEED !== 'true') {
      return c.html(
        renderSubmitWizardPage({
          submission: updated,
          session,
          presignEnabled,
          error: 'Please upload a valid PDF manuscript before publishing.',
        }),
        400
      );
    }

    const generatedPdf = generateAcademicPdf({
      id: 'draft',
      version: 1,
      title,
      authors: authors.map((a) => a.name),
      primaryCategory,
      categories: [primaryCategory, ...crossCategories],
      abstract,
      dateLabel: formatShortDate(new Date().toISOString()),
      comments,
      journalRef,
    });
    const r2Key = immutableUploadKey(id, 'pdf');
    const sha256 = await sha256Hex(generatedPdf);
    await c.env.PDF_BUCKET.put(r2Key, generatedPdf, {
      httpMetadata: { contentType: 'application/pdf' },
    });
    const demoAttachRes = await c.env.DB.prepare(
      `UPDATE submissions SET pdf_r2_key = ?, pdf_filename = 'generated.pdf', pdf_size_bytes = ?, pdf_sha256 = ?
       WHERE id = ? AND status IN ('draft', 'files_uploaded') AND pdf_r2_key IS NULL AND draft_rev = ?`
    )
      .bind(r2Key, generatedPdf.byteLength, sha256, id, safeRev)
      .run();
    if (demoAttachRes.meta && demoAttachRes.meta.changes > 0) {
      updated.pdf_r2_key = r2Key;
      updated.pdf_size_bytes = generatedPdf.byteLength;
      updated.pdf_sha256 = sha256;
    }
  }

  const user = (await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
    .bind(session.userId)
    .first<UserRow>())!;

  // Pin to the exact draft_rev the author reviewed in the form (if submitted) so a concurrent upload cannot slip in!
  const expectedDraftRev = safeRev;

  let pubResult: { paperId: string; version: number; pdfKey: string; jobId: string };
  try {
    pubResult = await publishSubmission(c.env, id, user, {
      expectedDraftRev,
      primaryCategory,
      crossCategoriesJson: JSON.stringify(crossCategories),
      title,
      authorsJson: JSON.stringify(authors),
      aiModelsJson,
      abstract,
      comments,
      reportNo,
      journalRef,
      doi,
      licenseUri,
    });
  } catch (err) {
    const status = (err as Error & { status?: number }).status;
    if (status === 400 || status === 409 || status === 422 || status === 503) {
      if (status === 503) c.header('Retry-After', '2');
      const freshSub = (await c.env.DB.prepare(`SELECT * FROM submissions WHERE id = ?`).bind(id).first<SubmissionRow>()) ?? updated;
      const mergedSub: SubmissionRow = {
        ...freshSub,
        primary_category: primaryCategory,
        cross_categories_json: JSON.stringify(crossCategories),
        title,
        authors_json: JSON.stringify(authors),
        ai_models_json: aiModelsJson,
        abstract,
        comments,
        report_no: reportNo,
        journal_ref: journalRef,
        doi,
        license_uri: licenseUri,
        policy_accepted: policyAccepted,
        author_certified: authorCertified,
      };
      return c.html(
        renderSubmitWizardPage({
          submission: mergedSub,
          session,
          presignEnabled,
          error: (err as Error).message || 'This submission cannot be published in its current state. Please review and try again.',
        }),
        status
      );
    }
    throw err;
  }
  const { paperId, version, pdfKey, jobId } = pubResult;

  // Dispatch async PDF validation via Queue, with guaranteed lease-guarded inline fallback if Queue is absent or send() fails!
  const runInlineValidation = async () => {
    if (!jobId || !pdfKey) return;
    const leaseToken = `inl_${randomToken(10)}`;
    const claimed = await claimValidationJob(c.env.DB, jobId, leaseToken);
    if (claimed.status !== 'claimed') return;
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
  };

  const dispatchValidation = async () => {
    if (!jobId || !pdfKey) return;
    if (c.env.INGEST_QUEUE) {
      try {
        await c.env.INGEST_QUEUE.send({ jobId, jobType: 'validate_pdf', paperId, version, r2Key: pdfKey });
        return;
      } catch {
        // Fall through to inline validation
      }
    }
    await runInlineValidation();
  };

  const origin = c.env.PUBLIC_ORIGIN || new URL(c.req.url).origin;
  const callerIp = c.req.header('cf-connecting-ip') ?? 'local';
  const tasks: Promise<unknown>[] = [dispatchValidation().catch(() => {})];
  // Send outbound receipt emails ONLY to verified user email addresses (prevents unsolicited mail abuse!)
  if (user.email_verified === 1) {
    tasks.push(
      sendSubmissionReceiptEmail(c.env, {
        to: user.email,
        username: user.username,
        origin,
        paperId,
        version,
        title,
        callerIp,
      }).catch(() => {})
    );
  }
  const bgPromise = Promise.all(tasks);
  try {
    c.executionCtx.waitUntil(bgPromise);
  } catch {
    await bgPromise;
  }

  return c.redirect(`/abs/${paperId}`);
});
