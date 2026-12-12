import { parseModels } from '../lib/models';
import type { SessionData, SubmissionRow } from '../types';
import { escAttr, escHtml, formatSizeKb, parseAuthors } from '../lib/format';
import { ALL_CATEGORIES } from '../lib/taxonomy';
import { renderPage } from './layout';
import { paperLabel } from '../lib/ids';

export function renderStartSubmissionPage(opts: {
  session: SessionData;
  drafts?: Array<{ id: string; title: string; primary_category: string; status: string; updated_at: string }>;
}): string {
  const { session, drafts = [] } = opts;
  const draftsHtml =
    drafts.length > 0
      ? `<div class="box" style="margin-top:1.25rem;">
    <h2 class="title is-5">Resume Unfinished Drafts (${drafts.length})</h2>
    <table class="table is-fullwidth is-striped is-hoverable is-narrow">
      <thead><tr><th>Title</th><th>Category</th><th>Updated</th><th></th></tr></thead>
      <tbody>
        ${drafts
          .map(
            (d) => `<tr>
          <td>${escHtml(d.title?.trim() || 'Untitled submission')}</td>
          <td><code>${escHtml(d.primary_category || '—')}</code></td>
          <td>${escHtml((d.updated_at || '').slice(0, 10))}</td>
          <td style="text-align:right;"><a href="/submit/${escAttr(d.id)}" class="button is-small is-link is-light">Resume</a></td>
        </tr>`
          )
          .join('\n')}
      </tbody>
    </table>
  </div>`
      : '';

  const content = `<div class="content" style="max-width:48rem;margin:0 auto;">
  <h1 class="title">Start a New AI-RXIV Submission</h1>
  <div class="box">
    <p>Prepare your manuscript PDF (up to 500 MiB) and optional LaTeX source archive, select your primary and cross-list subject categories, and publish with an immutable <code>YYMM.NNNNN</code> AI-RXIV identifier.</p>
    <p>Large PDFs upload directly to Cloudflare R2 object storage with <code>%PDF-</code> &amp; <code>%%EOF</code> structural integrity verification.</p>
    <form method="POST" action="/submit/new" style="margin-top:1.25rem;">
      <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
      <button type="submit" class="button is-link is-medium">Create New Submission Draft</button>
      <a href="/user" class="button is-light is-medium" style="margin-left:0.5rem;">Back to Dashboard</a>
    </form>
  </div>
  ${draftsHtml}
</div>`;

  return renderPage({
    title: 'Start Submission | AI-RXIV',
    mode: 'base',
    session,
    content,
  });
}

export function renderSubmitWizardPage(opts: {
  submission: SubmissionRow;
  session: SessionData;
  presignEnabled?: boolean;
  error?: string;
  notice?: string;
}): string {
  const { submission, session, presignEnabled, error, notice } = opts;
  const parsedAuthors = parseAuthors(submission.authors_json);
  const initialAuthors =
    parsedAuthors.length > 0
      ? parsedAuthors
      : [{ name: `${session.firstName} ${session.lastName}`.trim() || session.username }];
  const authorRowsHtml = initialAuthors
    .map(
      (a, idx) => `
      <div class="columns is-mobile mb-2 author-entry-row">
        <div class="column is-5">
          <input class="input" name="author_name_${idx}" value="${escAttr(a.name)}" required placeholder="Full author name (commas preserved)">
        </div>
        <div class="column is-4">
          <input class="input" name="author_affiliation_${idx}" value="${escAttr(a.affiliation ?? '')}" placeholder="Affiliation (optional)">
        </div>
        <div class="column is-3 is-flex" style="gap:0.4rem;">
          <input class="input" name="author_orcid_${idx}" value="${escAttr(a.orcid ?? '')}" placeholder="ORCID (0000-0000-0000-0000)">
          <button type="button" class="button is-light remove-author-btn" title="Remove author">&times;</button>
        </div>
      </div>`
    )
    .join('');
  const crossCats: string[] = (() => {
    try {
      const a = JSON.parse(submission.cross_categories_json);
      return Array.isArray(a) ? a : [];
    } catch {
      return [];
    }
  })();

  const catOptions = ALL_CATEGORIES.map(
    (c) =>
      `<option value="${escAttr(c.id)}"${submission.primary_category === c.id ? ' selected' : ''}>${escHtml(c.id)} — ${escHtml(c.name)}</option>`
  ).join('\n');

  const isReplacement = Boolean(submission.target_paper_id);

  const content = `<div class="content" style="max-width:56rem;margin:0 auto;">
  <div class="level">
    <div class="level-left">
      <h1 class="title">${isReplacement ? `Replace ${escHtml(paperLabel(submission.target_paper_id ?? ""))}` : 'Submit an Article to AI-RXIV'}</h1>
    </div>
    <div class="level-right">
      <a href="/user" class="button is-light is-small">Back to User Dashboard</a>
    </div>
  </div>

  <div class="notification is-info is-light" style="font-size:0.9rem;">
    <strong>Cloudflare R2 Zero-Copy Upload Engine:</strong> PDFs stream directly into 256-shard immutable Cloudflare R2 storage (<code>pdf/{shard2}/{yymm}/...</code>) with ${presignEnabled ? '<strong>direct-to-R2 SigV4 presigned URLs</strong> + ' : ''}resumable multipart support, O(1) <code>%PDF-</code> validation, and async Queue indexing.
  </div>

  ${error ? `<div class="notification is-danger is-light">${escHtml(error)}</div>` : ''}
  ${notice ? `<div class="notification is-success is-light">${escHtml(notice)}</div>` : ''}

  <!-- STEP 1: Direct-to-R2 Chunked PDF Upload -->
  <div class="box">
    <h2 class="title is-5">1. Upload Paper PDF (Zero-Copy R2 Stream)</h2>
    <p id="upload-status-text">
      ${
        submission.pdf_r2_key
          ? `<span class="tag is-success is-medium">PDF Uploaded</span> <strong>${escHtml(submission.pdf_filename || 'paper.pdf')}</strong> (${escHtml(formatSizeKb(submission.pdf_size_bytes))})`
          : isReplacement
          ? `Upload a new PDF for this replacement, or leave unchanged to update metadata only.`
          : `Select a PDF file below. Large PDFs stream directly into Cloudflare R2 in resumable chunks.`
      }
    </p>
    <div class="field has-addons" style="margin-top:0.75rem;">
      <div class="control is-expanded">
        <input type="file" id="pdf-file-input" accept="application/pdf,.pdf" class="input">
      </div>
      <div class="control">
        <button type="button" id="pdf-upload-btn" class="button is-link">Upload PDF to R2</button>
      </div>
    </div>
    <progress id="upload-progress" class="progress is-link" value="0" max="100" style="display:none;margin-top:0.5rem;"></progress>
    <p id="upload-log" class="help"></p>
  </div>

  <!-- STEP 2: Metadata, License & Publish -->
  <form method="POST" action="/submit/${escAttr(submission.id)}/publish" class="box">
    <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
    <input type="hidden" name="draft_rev" value="${escAttr(String(submission.draft_rev ?? 1))}">

    <h2 class="title is-5">2. Classification, Metadata &amp; License</h2>

    <div class="columns">
      <div class="column">
        <div class="field">
          <label class="label" for="primary_category">Primary Category</label>
          <div class="control">
            <div class="select is-fullwidth">
              <select id="primary_category" name="primary_category" required>${catOptions}</select>
            </div>
          </div>
        </div>
      </div>
      <div class="column">
        <div class="field">
          <label class="label" for="cross_categories">Cross-list Categories (comma-separated, optional)</label>
          <div class="control">
            <input class="input" id="cross_categories" name="cross_categories" value="${escAttr(crossCats.join(', '))}" placeholder="cs.LG, stat.ML">
          </div>
        </div>
      </div>
    </div>

    <div class="field">
      <label class="label" for="title">Title</label>
      <div class="control">
        <input class="input" id="title" name="title" maxlength="500" value="${escAttr(submission.title)}" required placeholder="Enter full paper title">
      </div>
    </div>

    <div class="field">
      <label class="label">Authors</label>
      <input type="hidden" id="author-count" name="author_count" value="${initialAuthors.length}">
      <div id="authors-list-container">${authorRowsHtml}</div>
      <div class="mt-1">
        <button type="button" id="add-author-btn" class="button is-small is-light">+ Add author</button>
      </div>
    </div>

    <div class="field">
      <label class="label" for="ai_models">AI models (optional)</label>
      <input class="input" id="ai_models" name="ai_models" value="${escAttr(parseModels(submission.ai_models_json).join(', '))}" aria-describedby="ai-models-help">
      <p class="help" id="ai-models-help">Separate model names with commas. Leave blank if unknown.</p>
    </div>

    <div class="field">
      <label class="label" for="abstract">Abstract</label>
      <div class="control">
        <textarea class="textarea" id="abstract" name="abstract" rows="6" maxlength="10000" required placeholder="Enter abstract (LaTeX math supported)...">${escHtml(submission.abstract)}</textarea>
      </div>
    </div>

    <div class="columns">
      <div class="column">
        <div class="field">
          <label class="label" for="comments">Comments (optional)</label>
          <input class="input" id="comments" name="comments" value="${escAttr(submission.comments)}" placeholder="15 pages, 5 figures">
        </div>
      </div>
      <div class="column">
        <div class="field">
          <label class="label" for="report_no">Report Number (optional)</label>
          <input class="input" id="report_no" name="report_no" value="${escAttr(submission.report_no)}">
        </div>
      </div>
    </div>

    <div class="columns">
      <div class="column">
        <div class="field">
          <label class="label" for="journal_ref">Journal Reference (optional)</label>
          <input class="input" id="journal_ref" name="journal_ref" value="${escAttr(submission.journal_ref)}">
        </div>
      </div>
      <div class="column">
        <div class="field">
          <label class="label" for="license_uri">License</label>
          <div class="select is-fullwidth">
            <select id="license_uri" name="license_uri">
              <option value="https://ai-rxiv.com/licenses/nonexclusive-distrib/1.0/"${submission.license_uri.includes('nonexclusive') ? ' selected' : ''}>AI-RXIV perpetual, non-exclusive license</option>
              <option value="http://creativecommons.org/licenses/by/4.0/"${submission.license_uri.includes('/by/4.0') ? ' selected' : ''}>CC BY 4.0 (Creative Commons Attribution)</option>
              <option value="http://creativecommons.org/licenses/by-sa/4.0/"${submission.license_uri.includes('/by-sa/4.0') ? ' selected' : ''}>CC BY-SA 4.0 (Attribution-ShareAlike)</option>
              <option value="http://creativecommons.org/licenses/by-nc-sa/4.0/"${submission.license_uri.includes('/by-nc-sa/4.0') ? ' selected' : ''}>CC BY-NC-SA 4.0 (Attribution-NonCommercial-ShareAlike)</option>
              <option value="http://creativecommons.org/publicdomain/zero/1.0/"${submission.license_uri.includes('zero/1.0') ? ' selected' : ''}>CC0 1.0 (Public Domain Dedication)</option>
            </select>
          </div>
        </div>
      </div>
    </div>

    <div class="field">
      <label class="checkbox">
        <input type="checkbox" name="policy_accepted" value="1"${submission.policy_accepted === 1 ? ' checked' : ''} required>
        I certify that I am an author or authorized proxy and agree to the <a href="/help/license">AI-RXIV submission policies and license</a>.
      </label>
    </div>

    <div class="field" style="margin-top:1.25rem;">
      <button type="submit" name="action" value="save" formnovalidate class="button is-light">Save Draft</button>
      <button type="submit" name="action" value="publish" class="button is-link is-medium" style="margin-left:0.5rem;">${isReplacement ? 'Publish New Version' : 'Submit Article &amp; Assign AI-RXIV ID'}</button>
    </div>
  </form>
</div>
<script>
(function() {
  var btn = document.getElementById('pdf-upload-btn');
  var input = document.getElementById('pdf-file-input');
  var prog = document.getElementById('upload-progress');
  var log = document.getElementById('upload-log');
  var statusText = document.getElementById('upload-status-text');
  var submissionId = ${JSON.stringify(submission.id)};
  var csrfToken = ${JSON.stringify(session.csrfToken)};
  var CHUNK_SIZE = 5 * 1024 * 1024;

  function getDraftRev() {
    var el = document.querySelector('input[name="draft_rev"]');
    var n = el ? parseInt(el.value, 10) : NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  function syncDraftRev(rev) {
    if (rev !== undefined && rev !== null) {
      var inputs = document.querySelectorAll('input[name="draft_rev"]');
      for (var k = 0; k < inputs.length; k++) {
        inputs[k].value = String(rev);
      }
    }
  }

  function renderUploadSuccess(filename, detailText) {
    while (statusText.firstChild) statusText.removeChild(statusText.firstChild);
    var badge = document.createElement('span');
    badge.className = 'tag is-success is-medium';
    badge.textContent = 'PDF Uploaded';
    var strong = document.createElement('strong');
    strong.textContent = filename;
    statusText.appendChild(badge);
    statusText.appendChild(document.createTextNode(' '));
    statusText.appendChild(strong);
    statusText.appendChild(document.createTextNode(' ' + detailText));
  }

  function setSubmitButtonsDisabled(disabled) {
    var btns = document.querySelectorAll('button[name="action"]');
    for (var k = 0; k < btns.length; k++) {
      btns[k].disabled = disabled;
    }
  }

  var authorsContainer = document.getElementById('authors-list-container');
  var authorCountInput = document.getElementById('author-count');
  var addAuthorBtn = document.getElementById('add-author-btn');

  function reindexAuthorRows() {
    if (!authorsContainer || !authorCountInput) return;
    var rows = authorsContainer.querySelectorAll('.author-entry-row');
    authorCountInput.value = String(rows.length);
    for (var i = 0; i < rows.length; i++) {
      var inputs = rows[i].querySelectorAll('input');
      if (inputs[0]) inputs[0].name = 'author_name_' + i;
      if (inputs[1]) inputs[1].name = 'author_affiliation_' + i;
      if (inputs[2]) inputs[2].name = 'author_orcid_' + i;
    }
  }

  function wireRemoveBtn(rmBtn) {
    rmBtn.addEventListener('click', function() {
      var rows = authorsContainer.querySelectorAll('.author-entry-row');
      if (rows.length <= 1) return;
      rmBtn.closest('.author-entry-row').remove();
      reindexAuthorRows();
    });
  }

  if (authorsContainer) {
    var existingBtns = authorsContainer.querySelectorAll('.remove-author-btn');
    for (var b = 0; b < existingBtns.length; b++) wireRemoveBtn(existingBtns[b]);
  }
  if (addAuthorBtn && authorsContainer) {
    addAuthorBtn.addEventListener('click', function() {
      var idx = authorsContainer.querySelectorAll('.author-entry-row').length;
      if (idx >= 100) {
        addAuthorBtn.disabled = true;
        addAuthorBtn.textContent = 'Maximum 100 authors reached';
        return;
      }
      var row = document.createElement('div');
      row.className = 'columns is-mobile mb-2 author-entry-row';
      var c1 = document.createElement('div'); c1.className = 'column is-5';
      var i1 = document.createElement('input'); i1.className = 'input'; i1.name = 'author_name_' + idx; i1.required = true; i1.placeholder = 'Full author name (commas preserved)';
      c1.appendChild(i1);
      var c2 = document.createElement('div'); c2.className = 'column is-4';
      var i2 = document.createElement('input'); i2.className = 'input'; i2.name = 'author_affiliation_' + idx; i2.placeholder = 'Affiliation (optional)';
      c2.appendChild(i2);
      var c3 = document.createElement('div'); c3.className = 'column is-3 is-flex'; c3.style.gap = '0.4rem';
      var i3 = document.createElement('input'); i3.className = 'input'; i3.name = 'author_orcid_' + idx; i3.placeholder = 'ORCID (0000-0000-0000-0000)';
      var rm = document.createElement('button'); rm.type = 'button'; rm.className = 'button is-light remove-author-btn'; rm.title = 'Remove author'; rm.textContent = '\u00d7';
      wireRemoveBtn(rm);
      c3.appendChild(i3); c3.appendChild(rm);
      row.appendChild(c1); row.appendChild(c2); row.appendChild(c3);
      authorsContainer.appendChild(row);
      reindexAuthorRows();
    });
  }

  if (input) {
    input.addEventListener('change', function() {
      var prev = window.__pendingAirxivUpload;
      window.__pendingAirxivUpload = null;
      if (prev && prev.uploadId) {
        fetch('/api/v1/uploads/' + encodeURIComponent(prev.uploadId), {
          method: 'DELETE',
          headers: { 'X-CSRF-Token': csrfToken }
        }).catch(function() {});
      }
    });
  }
  if (btn && input) {
    btn.addEventListener('click', async function() {
      var file = input.files && input.files[0];
      if (!file) { log.textContent = 'Please select a PDF file first.'; return; }
      btn.disabled = true;
      input.disabled = true;
      setSubmitButtonsDisabled(true);
      prog.style.display = 'block';
      prog.value = 5;
      log.textContent = 'Initializing Cloudflare R2 upload...';
      var activeUploadId = null;
      try {
        var curDraftRev = getDraftRev();
        if (file.size <= CHUNK_SIZE) {
          var directUrl = '/api/v1/uploads/direct?submissionId=' + encodeURIComponent(submissionId) + '&filename=' + encodeURIComponent(file.name) + (curDraftRev !== null ? '&expectedDraftRev=' + curDraftRev : '');
          var res = await fetch(directUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/pdf', 'X-CSRF-Token': csrfToken },
            body: file
          });
          var data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Upload failed');
          syncDraftRev(data.draftRev);
          prog.value = 100;
          renderUploadSuccess(file.name, '(' + Math.max(1, Math.round(file.size / 1024)) + ' KB)');
          log.textContent = 'Stored in immutable Cloudflare R2 key: ' + data.r2Key;
        } else {
          var saved = window.__pendingAirxivUpload;
          var parts = [];
          var totalParts = Math.ceil(file.size / CHUNK_SIZE);
          // Match strictly on the exact selected File object reference (saved.file === file), NEVER name+size alone!
          var uploadedMap = {};
          if (saved && saved.file === file && saved.submissionId === submissionId && saved.uploadId && Array.isArray(saved.parts)) {
            activeUploadId = saved.uploadId;
            parts = saved.parts.slice();
            totalParts = saved.totalParts || totalParts;
            for (var k = 0; k < parts.length; k++) {
              uploadedMap[parts[k].partNumber] = parts[k].etag;
            }
            prog.value = Math.round((parts.length / totalParts) * 90);
            log.textContent = parts.length >= totalParts
              ? 'Resuming finalization of already-uploaded ' + totalParts + ' R2 parts...'
              : 'Resuming upload from part ' + (parts.length + 1) + ' of ' + totalParts + '...';
          } else {
            window.__pendingAirxivUpload = null;
            var initPayload = { submissionId: submissionId, filename: file.name, contentType: 'application/pdf', expectedSize: file.size };
            if (curDraftRev !== null) initPayload.expectedDraftRev = curDraftRev;
            var initRes = await fetch('/api/v1/uploads/init', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
              body: JSON.stringify(initPayload)
            });
            var initData = await initRes.json();
            if (!initRes.ok) throw new Error(initData.error || 'Init failed');
            activeUploadId = initData.uploadId;
          }
          for (var i = 0; i < totalParts; i++) {
            var partNumber = i + 1;
            if (uploadedMap[partNumber]) continue;
            var slice = file.slice(i * CHUNK_SIZE, Math.min(file.size, (i + 1) * CHUNK_SIZE));
            var pRes = null;
            var pData = null;
            for (var pAttempt = 0; pAttempt < 3; pAttempt++) {
              log.textContent = 'Streaming part ' + partNumber + ' of ' + totalParts + (pAttempt > 0 ? ' (retry ' + (pAttempt + 1) + '/3)' : '') + ' directly to Cloudflare R2...';
              try {
                pRes = await fetch('/api/v1/uploads/' + encodeURIComponent(activeUploadId) + '/part?partNumber=' + partNumber, {
                  method: 'PUT',
                  headers: { 'X-CSRF-Token': csrfToken },
                  body: slice
                });
                pData = await pRes.json();
                var pRetryable = pRes.status >= 500 || pRes.status === 429 || Boolean(pData && pData.retryable);
                if (pRes.ok || !pRetryable) break;
              } catch (_partNetErr) {
                pRes = null;
                pData = null;
              }
              await new Promise(function(r) { setTimeout(r, 800 * (pAttempt + 1)); });
            }
            if (!pRes || !pRes.ok) {
              var keepPartForRetry = !pRes || pRes.status >= 500 || pRes.status === 429 || Boolean(pData && pData.retryable);
              if (keepPartForRetry && parts.length > 0) {
                window.__pendingAirxivUpload = { file: file, submissionId: submissionId, uploadId: activeUploadId, parts: parts, totalParts: totalParts };
                activeUploadId = null;
                throw new Error((pData && pData.error) || 'Transient failure on part ' + partNumber + '; click Upload again to resume without re-uploading earlier parts');
              }
              window.__pendingAirxivUpload = null;
              throw new Error((pData && pData.error) || 'Part upload failed');
            }
            parts.push({ partNumber: partNumber, etag: pData.etag });
            uploadedMap[partNumber] = pData.etag;
            prog.value = Math.round((parts.length / totalParts) * 90);
          }
          log.textContent = 'Finalizing R2 multipart upload & validating PDF...';
          var compRes = null;
          var compData = null;
          for (var attempt = 0; attempt < 3; attempt++) {
            try {
              compRes = await fetch('/api/v1/uploads/' + encodeURIComponent(activeUploadId) + '/complete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                body: JSON.stringify({ parts: parts })
              });
              compData = await compRes.json();
              var isRetryable = compRes.status >= 500 || Boolean(compData && compData.retryable);
              if (compRes.ok || !isRetryable) break;
            } catch (_netErr) {
              compRes = null;
              compData = null;
            }
            log.textContent = 'Temporary error finalizing assembled upload; retrying (' + (attempt + 2) + '/3)...';
            await new Promise(function(r) { setTimeout(r, 1000 * (attempt + 1)); });
          }
          if (!compRes || !compRes.ok) {
            var keepForRetry = !compRes || compRes.status >= 500 || Boolean(compData && compData.retryable);
            if (keepForRetry) {
              window.__pendingAirxivUpload = { file: file, submissionId: submissionId, uploadId: activeUploadId, parts: parts, totalParts: totalParts };
              activeUploadId = null;
            } else {
              // Terminal error (400/404/409 non-retryable/413/422): clear saved retry state so next Upload click starts fresh!
              window.__pendingAirxivUpload = null;
            }
            throw new Error((compData && compData.error) || 'Temporary network/server error finalizing upload; click Upload again to retry completion');
          }
          window.__pendingAirxivUpload = null;
          activeUploadId = null;
          syncDraftRev(compData.draftRev);
          prog.value = 100;
          renderUploadSuccess(file.name, '(' + (file.size / (1024 * 1024)).toFixed(2) + ' MB, ' + totalParts + ' R2 parts)');
          log.textContent = 'Verified %PDF header and stored in Cloudflare R2 at ' + compData.r2Key;
        }
      } catch (err) {
        if (activeUploadId) {
          fetch('/api/v1/uploads/' + encodeURIComponent(activeUploadId), {
            method: 'DELETE',
            headers: { 'X-CSRF-Token': csrfToken }
          }).catch(function() {});
          activeUploadId = null;
        }
        log.textContent = 'Error: ' + (err && err.message ? err.message : String(err));
      } finally {
        btn.disabled = false;
        input.disabled = false;
        setSubmitButtonsDisabled(false);
      }
    });
  }
})();
</script>`;

  return renderPage({
    title: isReplacement ? `Replace ${submission.target_paper_id} | AI-RXIV` : 'Submit | AI-RXIV e-Print archive',
    mode: 'base',
    session,
    content,
  });
}
