import type { PaperRow, SessionData, SubmissionRow, UserRow } from '../types';
import type { ApiKeyRow } from '../lib/auth';
import { escAttr, escHtml, formatShortDate, formatSizeKb } from '../lib/format';
import { ALL_CATEGORIES } from '../lib/taxonomy';
import { renderPage } from './layout';
import { paperLabel } from '../lib/ids';

export function renderLoginPage(opts: {
  csrfToken: string;
  nextPage: string;
  error?: string;
  notice?: string;
  username?: string;
  session: SessionData | null;
}): string {
  const extraHead = `<style>
  @media screen and (max-width: 1087px) {
    main.container { width: 100%; }
  }
  .login-panel {
    box-sizing: border-box;
    width: 100%;
    max-width: 36rem;
    margin: 0 auto;
    padding: 0 1rem;
  }
</style>`;

  const errorBanner = opts.error
    ? `<div class="notification is-danger is-light" style="margin-top:1rem;">${escHtml(opts.error)}</div>`
    : '';
  const noticeBanner = opts.notice
    ? `<div class="notification is-info is-light" style="margin-top:1rem;">${escHtml(opts.notice)}</div>`
    : '';

  const content = `<div class="login-panel">
  <h1>Log in to AI-RXIV</h1>

  <div style="border:1px solid #BDD4F2; border-radius:0.75em; padding: 1em 1.5em; background-color: #EEF4FC" class="message-alert">
    <p>By signing in to AI-RXIV, you agree to the <a href="/help/policies/privacy_policy">AI-RXIV Privacy Policy</a> and open-access submission guidelines.</p>
  </div>

  ${errorBanner}${noticeBanner}

  <form name="user-login" method="POST" action="/login" class="breathe-vertical">
    <input type="hidden" name="csrf_token" value="${escAttr(opts.csrfToken)}">
    <input type="hidden" name="next_page" value="${escAttr(opts.nextPage)}">
    <fieldset class="fieldset ">
      <legend class="title is-4 has-text-weight-semibold">If you're already registered</legend>

      <div class="field">
        <div class="control">
          <label class="label" for="username">Username or e-mail</label>
          <input class="input is-medium " id="username" name="username"
                 type="text" value="${escAttr(opts.username ?? '')}" autocomplete="username" autocapitalize="none"
                 spellcheck="false" required autofocus>
        </div>
      </div>
      <div class="field">
        <div class="control">
          <label class="label" for="password">Password</label>
          <input class="input is-medium " id="password" name="password"
                 type="password" autocomplete="current-password" required>
          <p class="help"><a href="/user/lost_password">Forgot your password?</a></p>
        </div>
      </div>
      <div class="field">
        <div class="control">
          <input type="submit" value="Log in" class="button is-link">
        </div>
      </div>
    </fieldset>
  </form>

  <h2>New to AI-RXIV?</h2>
  <p><a class="button is-link" href="/user/register">Register for an account</a></p>
  <p>Registration is required to submit or update papers, but is not necessary to browse or read them.</p>
</div>`;

  return renderPage({
    title: 'Log in | AI-RXIV e-Print archive',
    mode: 'base',
    session: opts.session,
    extraHead,
    content,
  });
}

export function renderRegisterPage(opts: {
  csrfToken: string;
  error?: string;
  values?: Record<string, string>;
  session: SessionData | null;
}): string {
  const v = opts.values ?? {};
  const extraHead = `<style>
  .register-panel { box-sizing: border-box; width: 100%; max-width: 44rem; margin: 0 auto; padding: 0 1rem; }
</style>`;

  const catOpts = ALL_CATEGORIES.map(
    (c) =>
      `<option value="${escAttr(c.id)}"${(v.default_category || 'cs.AI') === c.id ? ' selected' : ''}>${escHtml(c.id)} — ${escHtml(c.name)}</option>`
  ).join('\n');

  const content = `<div class="register-panel">
  <h1>Register for AI-RXIV</h1>
  <p><strong>Create one author account:</strong> AI-RXIV associates papers that you submit with your author profile. Registration is required to submit or replace manuscripts, but never required to read them.</p>

  ${opts.error ? `<div class="notification is-danger is-light">${escHtml(opts.error)}</div>` : ''}

  <form method="POST" action="/user/register" class="breathe-vertical">
    <input type="hidden" name="csrf_token" value="${escAttr(opts.csrfToken)}">

    <fieldset class="fieldset">
      <legend class="title is-4 has-text-weight-semibold">Account Credentials</legend>
      <div class="field">
        <label class="label" for="email">Email</label>
        <div class="control">
          <input class="input" type="email" id="email" name="email" value="${escAttr(v.email ?? '')}" required placeholder="researcher@university.edu">
        </div>
        <p class="help">A single-use verification link will be dispatched to this address.</p>
      </div>

      <div class="field">
        <label class="label" for="username">Username</label>
        <div class="control">
          <input class="input" type="text" id="username" name="username" value="${escAttr(v.username ?? '')}" maxlength="20" pattern="[A-Za-z0-9_\\-]{3,20}" required placeholder="jdoe">
        </div>
        <p class="help">3–20 letters, digits, hyphens, or underscores.</p>
      </div>

      <div class="columns">
        <div class="column">
          <div class="field">
            <label class="label" for="password">Enter Password</label>
            <div class="control">
              <input class="input" type="password" id="password" name="password" minlength="8" required>
            </div>
          </div>
        </div>
        <div class="column">
          <div class="field">
            <label class="label" for="_password">Re-enter Password</label>
            <div class="control">
              <input class="input" type="password" id="_password" name="_password" minlength="8" required>
            </div>
          </div>
        </div>
      </div>
    </fieldset>

    <fieldset class="fieldset">
      <legend class="title is-4 has-text-weight-semibold">Author Profile &amp; Affiliation</legend>
      <div class="columns">
        <div class="column">
          <div class="field">
            <label class="label" for="first_name">First Name</label>
            <div class="control">
              <input class="input" type="text" id="first_name" name="first_name" value="${escAttr(v.first_name ?? '')}" required>
            </div>
          </div>
        </div>
        <div class="column">
          <div class="field">
            <label class="label" for="last_name">Last Name</label>
            <div class="control">
              <input class="input" type="text" id="last_name" name="last_name" value="${escAttr(v.last_name ?? '')}" required>
            </div>
          </div>
        </div>
      </div>

      <div class="field">
        <label class="label" for="affiliation">Organization / Institution</label>
        <div class="control">
          <input class="input" type="text" id="affiliation" name="affiliation" value="${escAttr(v.affiliation ?? '')}" placeholder="Research University or Lab">
        </div>
      </div>

      <div class="columns">
        <div class="column">
          <div class="field">
            <label class="label" for="career_status">Career Status</label>
            <div class="control">
              <div class="select is-fullwidth">
                <select id="career_status" name="career_status">
                  ${['Professor', 'Staff', 'Post doc', 'Grad student', 'Undergraduate', 'Researcher', 'Other']
                    .map((s) => `<option value="${s}"${(v.career_status || 'Researcher') === s ? ' selected' : ''}>${s}</option>`)
                    .join('')}
                </select>
              </div>
            </div>
          </div>
        </div>
        <div class="column">
          <div class="field">
            <label class="label" for="default_category">Default Subject Category</label>
            <div class="control">
              <div class="select is-fullwidth">
                <select id="default_category" name="default_category">${catOpts}</select>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="field">
        <label class="label" for="orcid">ORCID iD (optional)</label>
        <div class="control">
          <input class="input" type="text" id="orcid" name="orcid" value="${escAttr(v.orcid ?? '')}" placeholder="0000-0002-1825-0097">
        </div>
      </div>

      <div class="field">
        <div class="control">
          <button type="submit" class="button is-link is-medium">Register</button>
          <a href="/login" class="button is-light is-medium" style="margin-left:0.5rem;">Back to Log in</a>
        </div>
      </div>
    </fieldset>
  </form>
</div>`;

  return renderPage({
    title: 'Register | AI-RXIV e-Print archive',
    mode: 'base',
    session: opts.session,
    extraHead,
    content,
  });
}

export function renderLostPasswordPage(opts: {
  csrfToken: string;
  message?: string;
  error?: string;
  devResetLink?: string;
  session: SessionData | null;
}): string {
  const content = `<div style="max-width:36rem;margin:0 auto;padding:0 1rem;">
  <h1>Reset AI-RXIV Password</h1>
  ${opts.error ? `<div class="notification is-danger is-light">${escHtml(opts.error)}</div>` : ''}
  ${opts.message ? `<div class="notification is-info is-light">${escHtml(opts.message)}${opts.devResetLink ? `<br/><br/><a href="${escAttr(opts.devResetLink)}" class="button is-small is-link">Dev Reset Link &raquo;</a>` : ''}</div>` : ''}
  <form method="POST" action="/user/lost_password" class="breathe-vertical">
    <input type="hidden" name="csrf_token" value="${escAttr(opts.csrfToken)}">
    <fieldset class="fieldset">
      <legend class="title is-5">Request password reset</legend>
      <div class="field">
        <label class="label" for="email">Registered e-mail address or username</label>
        <div class="control">
          <input class="input is-medium" type="text" id="email" name="email" required>
        </div>
      </div>
      <div class="field">
        <button type="submit" class="button is-link">Send Reset Instructions</button>
        <a href="/login" class="button is-light" style="margin-left:0.5rem;">Return to Login</a>
      </div>
    </fieldset>
  </form>
</div>`;

  return renderPage({
    title: 'Lost Password | AI-RXIV e-Print archive',
    mode: 'base',
    session: opts.session,
    content,
  });
}

export function renderResetPasswordPage(opts: {
  csrfToken: string;
  token: string;
  error?: string;
  session: SessionData | null;
}): string {
  const content = `<div style="max-width:36rem;margin:0 auto;padding:0 1rem;">
  <h1>Choose a New Password</h1>
  ${opts.error ? `<div class="notification is-danger is-light">${escHtml(opts.error)}</div>` : ''}
  <form method="POST" action="/user/reset_password" class="breathe-vertical">
    <input type="hidden" name="csrf_token" value="${escAttr(opts.csrfToken)}">
    <input type="hidden" name="token" value="${escAttr(opts.token)}">
    <fieldset class="fieldset">
      <legend class="title is-5">Set new password</legend>
      <div class="field">
        <label class="label" for="password">New Password (min 8 characters)</label>
        <input class="input is-medium" type="password" id="password" name="password" minlength="8" required>
      </div>
      <div class="field">
        <label class="label" for="_password">Confirm New Password</label>
        <input class="input is-medium" type="password" id="_password" name="_password" minlength="8" required>
      </div>
      <div class="field">
        <button type="submit" class="button is-link">Reset Password</button>
      </div>
    </fieldset>
  </form>
</div>`;

  return renderPage({
    title: 'Reset Password | AI-RXIV e-Print archive',
    mode: 'base',
    session: opts.session,
    content,
  });
}

export function renderChangePasswordPage(opts: {
  session: SessionData;
  error?: string;
}): string {
  const content = `<div style="max-width:36rem;margin:0 auto;padding:0 1rem;">
  <h1 class="title">Change Password</h1>
  ${opts.error ? `<div class="notification is-danger is-light">${escHtml(opts.error)}</div>` : ''}
  <form method="POST" action="/user/password" class="box">
    <input type="hidden" name="csrf_token" value="${escAttr(opts.session.csrfToken)}">
    <div class="field">
      <label class="label" for="current_password">Current Password</label>
      <input class="input" type="password" id="current_password" name="current_password" required>
    </div>
    <div class="field">
      <label class="label" for="new_password">New Password (min 8 characters)</label>
      <input class="input" type="password" id="new_password" name="new_password" minlength="8" required>
    </div>
    <div class="field">
      <label class="label" for="confirm_password">Confirm New Password</label>
      <input class="input" type="password" id="confirm_password" name="confirm_password" minlength="8" required>
    </div>
    <div class="field">
      <button type="submit" class="button is-link">Update Password</button>
      <a href="/user" class="button is-light" style="margin-left:0.5rem;">Cancel</a>
    </div>
  </form>
</div>`;

  return renderPage({
    title: 'Change Password | AI-RXIV e-Print archive',
    mode: 'base',
    session: opts.session,
    content,
  });
}

export function renderUserDashboardPage(opts: {
  user: UserRow;
  submissions: SubmissionRow[];
  publishedPapers: PaperRow[];
  activeSessions: { id: string; user_agent: string; ip_prefix: string; created_at: string; expires_at_ms: number }[];
  apiKeys?: ApiKeyRow[];
  session: SessionData;
  notice?: string;
  devVerifyLink?: string;
  newlyCreatedApiKey?: string;
}): string {
  const { user, submissions, publishedPapers, activeSessions, apiKeys = [], session, notice, devVerifyLink, newlyCreatedApiKey } = opts;

  const subsRows =
    submissions.length > 0
      ? submissions
          .map(
            (s) => `<tr>
        <td><code>${escHtml(s.id.slice(0, 12))}</code></td>
        <td>${s.paper_id ? `<a href="/abs/${escAttr(s.paper_id)}">${escHtml(paperLabel(s.paper_id))}</a>` : escHtml(s.title || '(Untitled draft)')}${s.target_paper_id ? ` <span class="tag is-info is-light">Replace ${escHtml(s.target_paper_id)}</span>` : ''}</td>
        <td>${escHtml(s.primary_category)}</td>
        <td><span class="tag ${s.status === 'published' ? 'is-success' : 'is-warning'} is-light">${escHtml(s.status)}</span></td>
        <td>${s.pdf_size_bytes > 0 ? escHtml(formatSizeKb(s.pdf_size_bytes)) : '—'}</td>
        <td>${s.status !== 'published' ? `<a href="/submit/${escAttr(s.id)}" class="button is-small is-link is-outlined">Continue</a>` : `<a href="/pdf/${escAttr(s.paper_id ?? '')}" class="button is-small is-light">PDF</a>`}</td>
      </tr>`
          )
          .join('\n')
      : `<tr><td colspan="6" class="has-text-grey">You have no submissions yet. Click <strong>Start New Submission</strong> to upload a PDF and publish to AI-RXIV.</td></tr>`;

  const papersRows =
    publishedPapers.length > 0
      ? publishedPapers
          .map(
            (p) => `<tr>
        <td><a href="/abs/${escAttr(p.id)}"><strong>${escHtml(paperLabel(p.id))}</strong></a> v${p.latest_version}</td>
        <td>${escHtml(p.title)}${p.status === 'withdrawn' ? ' <span class="tag is-danger is-light">Withdrawn</span>' : ''}</td>
        <td>${escHtml(p.primary_category)}</td>
        <td>${escHtml(formatShortDate(p.submitted_at))}</td>
        <td style="white-space:nowrap;">
          ${p.status !== 'withdrawn' ? `<a href="/pdf/${escAttr(p.id)}" class="button is-small is-light">PDF</a>` : ''}
          <form method="POST" action="/submit/replace/${escAttr(p.id)}" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
            <button type="submit" class="button is-small is-link is-outlined">Replace (v${p.latest_version + 1})</button>
          </form>
          ${
            p.status !== 'withdrawn'
              ? `<form method="POST" action="/user/withdraw/${escAttr(p.id)}" style="display:inline;">
            <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
            <input type="hidden" name="reason" value="Withdrawn by author.">
            <button type="submit" class="button is-small is-danger is-outlined">Withdraw</button>
          </form>`
              : ''
          }
        </td>
      </tr>`
          )
          .join('\n')
      : `<tr><td colspan="5" class="has-text-grey">No published papers owned by this account yet.</td></tr>`;

  const quotaPct = user.storage_quota_bytes > 0 ? Math.min(100, Math.round((user.storage_used_bytes / user.storage_quota_bytes) * 100)) : 0;

  const emailVerificationRow =
    user.email_verified === 1
      ? `<span class="tag is-success is-light">Verified</span>`
      : `<span class="tag is-warning is-light">Unverified</span>
         <form method="POST" action="/user/resend_verification" style="display:inline;margin-left:0.5rem;">
           <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
           <button type="submit" class="button is-small is-link is-outlined">Resend Verification Email</button>
         </form>${
           devVerifyLink
             ? ` <a href="${escAttr(devVerifyLink)}" class="button is-small is-link" style="margin-left:0.35rem;">Dev Verify Link &raquo;</a>`
             : ''
         }`;

  const content = `<div class="content">
  <div class="level">
    <div class="level-left">
      <h1 class="title">User Account: ${escHtml(user.username)}</h1>
    </div>
    <div class="level-right">
      <form method="POST" action="/submit/new" style="display:inline;">
        <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
        <button type="submit" class="button is-link">Start New Submission</button>
      </form>
      <a href="/user/profile" class="button is-light" style="margin-left:0.5rem;">Change User Information</a>
      <a href="/user/password" class="button is-light" style="margin-left:0.5rem;">Change Password</a>
      <form method="POST" action="/logout" style="display:inline;margin-left:0.5rem;">
        <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
        <button type="submit" class="button is-danger is-outlined">Log out</button>
      </form>
    </div>
  </div>

  ${notice ? `<div class="notification is-info is-light">${escHtml(notice)}</div>` : ''}
  ${
    newlyCreatedApiKey
      ? `<div class="notification is-success is-light">
    <p><strong>New Bearer API Key (shown once — copy now):</strong></p>
    <p style="margin-top:0.5rem;"><code style="font-size:0.95rem;user-select:all;">${escHtml(newlyCreatedApiKey)}</code></p>
    <p class="help" style="margin-top:0.35rem;">Use header <code>Authorization: Bearer ${escHtml(newlyCreatedApiKey.slice(0, 15))}...</code> for agent uploads &amp; <code>POST /api/v1/papers</code>. See <a href="/llms.txt">/llms.txt</a>.</p>
  </div>`
      : ''
  }

  <div class="box">
    <h2 class="title is-5">User Information</h2>
    <table class="table is-narrow is-fullwidth">
      <tbody>
        <tr><th style="width:14rem;">Name</th><td>${escHtml(`${user.first_name} ${user.last_name}`.trim() || user.username)}</td></tr>
        <tr><th>E-mail</th><td>${escHtml(user.email)} &nbsp; ${emailVerificationRow}</td></tr>
        <tr><th>Affiliation</th><td>${escHtml(user.affiliation || 'Not specified')}</td></tr>
        <tr><th>Career Status</th><td>${escHtml(user.career_status)}</td></tr>
        <tr><th>Default Category</th><td><code>${escHtml(user.default_category)}</code></td></tr>
        <tr><th>ORCID</th><td>${user.orcid ? `<a href="https://orcid.org/${escAttr(user.orcid)}" target="_blank" rel="noopener">${escHtml(user.orcid)}</a>` : 'Not linked'}</td></tr>
        <tr><th>R2 Storage Quota</th><td>${escHtml(formatSizeKb(user.storage_used_bytes))} used of ${escHtml(formatSizeKb(user.storage_quota_bytes))} (${quotaPct}%)</td></tr>
        <tr><th>Endorsement Status</th><td>${user.is_endorser ? 'Authorized to submit &amp; endorse' : 'Standard submitter (endorsement earned after verified history)'}</td></tr>
      </tbody>
    </table>
  </div>

  <div class="box">
    <h2 class="title is-5">Your Submissions</h2>
    <table class="table is-striped is-fullwidth is-hoverable">
      <thead>
        <tr><th>ID</th><th>Title / Paper</th><th>Category</th><th>Status</th><th>PDF Size</th><th>Action</th></tr>
      </thead>
      <tbody>${subsRows}</tbody>
    </table>
  </div>

  <div class="box">
    <h2 class="title is-5">Articles You Own</h2>
    <table class="table is-striped is-fullwidth is-hoverable">
      <thead>
        <tr><th>Identifier</th><th>Title</th><th>Category</th><th>Submitted</th><th>Actions</th></tr>
      </thead>
      <tbody>${papersRows}</tbody>
    </table>
  </div>

  <div class="box">
    <div class="level">
      <div class="level-left"><h2 class="title is-5">Personal Agent API Keys (${apiKeys.length})</h2></div>
      <div class="level-right">
        <form method="POST" action="/user/api-keys" style="display:flex;gap:0.4rem;align-items:center;">
          <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
          <input class="input is-small" type="text" name="key_name" placeholder="Agent / CLI name" maxlength="80" style="width:13rem;" required>
          <button type="submit" class="button is-small is-link">Create API Key</button>
        </form>
      </div>
    </div>
    <p class="help" style="margin-bottom:0.75rem;">Authenticate autonomous AI agents &amp; scripts with <code>Authorization: Bearer airxiv_...</code> for direct-to-R2 presigned uploads and <code>POST /api/v1/papers</code>. See <a href="/llms.txt">/llms.txt</a>.</p>
    <table class="table is-narrow is-fullwidth is-size-7">
      <thead><tr><th>Name</th><th>Prefix</th><th>Created</th><th>Last Used</th><th>Action</th></tr></thead>
      <tbody>
        ${
          apiKeys.length > 0
            ? apiKeys
                .map(
                  (k) => `<tr>
          <td><strong>${escHtml(k.name)}</strong></td>
          <td><code>${escHtml(k.key_prefix)}...</code></td>
          <td>${escHtml(k.created_at)}</td>
          <td>${escHtml(k.last_used_at || 'Never')}</td>
          <td>
            <form method="POST" action="/user/api-keys/${escAttr(k.id)}/revoke" style="display:inline;">
              <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
              <button type="submit" class="button is-small is-danger is-outlined">Revoke</button>
            </form>
          </td>
        </tr>`
                )
                .join('\n')
            : `<tr><td colspan="5" class="has-text-grey">No active API keys. Create one above to enable programmatic agent publishing.</td></tr>`
        }
      </tbody>
    </table>
  </div>

  <div class="box">
    <div class="level">
      <div class="level-left"><h2 class="title is-5">Active Sessions (${activeSessions.length})</h2></div>
      <div class="level-right">
        <form method="POST" action="/user/sessions/revoke-others">
          <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
          <button type="submit" class="button is-small is-warning is-outlined">Sign Out All Other Sessions</button>
        </form>
      </div>
    </div>
    <table class="table is-narrow is-fullwidth is-size-7">
      <thead><tr><th>Status</th><th>IP</th><th>Client</th><th>Created</th></tr></thead>
      <tbody>
        ${activeSessions
          .map(
            (s) => `<tr>
          <td>${s.id === session.sessionId ? '<span class="tag is-success is-light">Current</span>' : '<span class="tag is-light">Active</span>'}</td>
          <td><code>${escHtml(s.ip_prefix || '—')}</code></td>
          <td>${escHtml((s.user_agent || 'Unknown').slice(0, 80))}</td>
          <td>${escHtml(s.created_at)}</td>
        </tr>`
          )
          .join('\n')}
      </tbody>
    </table>
  </div>
</div>`;

  return renderPage({
    title: 'User Account | AI-RXIV e-Print archive',
    mode: 'base',
    session,
    content,
  });
}

export function renderProfileEditPage(opts: {
  user: UserRow;
  session: SessionData;
  notice?: string;
}): string {
  const { user, session, notice } = opts;
  const catOpts = ALL_CATEGORIES.map(
    (c) =>
      `<option value="${escAttr(c.id)}"${user.default_category === c.id ? ' selected' : ''}>${escHtml(c.id)} — ${escHtml(c.name)}</option>`
  ).join('\n');

  const content = `<div style="max-width:42rem;margin:0 auto;">
  <h1 class="title">Update User Information</h1>
  ${notice ? `<div class="notification is-success is-light">${escHtml(notice)}</div>` : ''}
  <form method="POST" action="/user/profile" class="box">
    <input type="hidden" name="csrf_token" value="${escAttr(session.csrfToken)}">
    <div class="columns">
      <div class="column">
        <label class="label">First Name</label>
        <input class="input" name="first_name" value="${escAttr(user.first_name)}" required>
      </div>
      <div class="column">
        <label class="label">Last Name</label>
        <input class="input" name="last_name" value="${escAttr(user.last_name)}" required>
      </div>
    </div>
    <div class="field">
      <label class="label">Affiliation</label>
      <input class="input" name="affiliation" value="${escAttr(user.affiliation)}">
    </div>
    <div class="field">
      <label class="label">Country</label>
      <input class="input" name="country" value="${escAttr(user.country)}">
    </div>
    <div class="field">
      <label class="label">Home Page URL</label>
      <input class="input" name="home_page" value="${escAttr(user.home_page)}" placeholder="https://...">
    </div>
    <div class="field">
      <label class="label">ORCID iD</label>
      <input class="input" name="orcid" value="${escAttr(user.orcid)}" placeholder="0000-0002-1825-0097">
    </div>
    <div class="field">
      <label class="label">Default Subject Category</label>
      <div class="select is-fullwidth">
        <select name="default_category">${catOpts}</select>
      </div>
    </div>
    <div class="field">
      <button type="submit" class="button is-link">Save Changes</button>
      <a href="/user" class="button is-light" style="margin-left:0.5rem;">Cancel</a>
    </div>
  </form>
</div>`;

  return renderPage({
    title: 'Update Profile | AI-RXIV e-Print archive',
    mode: 'base',
    session,
    content,
  });
}

export function renderVerifyEmailConfirmPage(opts: {
  session: SessionData;
  token: string;
  email: string;
}): string {
  const content = `<div style="max-width:520px;margin:1.5rem auto;">
  <h1 class="title is-4">Confirm Email Verification</h1>
  <p style="margin-bottom:1rem;">Confirm that you want to verify <strong>${escHtml(opts.email)}</strong> for account <strong>${escHtml(opts.session.username)}</strong>.</p>
  <form method="POST" action="/user/verify_email">
    <input type="hidden" name="csrf_token" value="${escAttr(opts.session.csrfToken)}">
    <input type="hidden" name="token" value="${escAttr(opts.token)}">
    <div class="field">
      <button type="submit" class="button is-link">Confirm Email Address</button>
      <a href="/user" class="button is-light" style="margin-left:0.5rem;">Cancel</a>
    </div>
  </form>
</div>`;

  return renderPage({
    title: 'Confirm Email Verification | AI-RXIV e-Print archive',
    mode: 'base',
    session: opts.session,
    content,
  });
}
