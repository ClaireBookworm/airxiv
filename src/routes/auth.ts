import { Hono } from 'hono';
import type { Env, PaperRow, SubmissionRow, UserRow } from '../types';
import {
  changePasswordGuardedAtomic,
  checkRateLimit,
  constantTimeEqual,
  consumeEmailVerificationToken,
  createApiKey,
  createEmailVerificationToken,
  createPasswordResetToken,
  createSession,
  destroySession,
  getSession,
  hashPassword,
  isPasswordResetTokenValid,
  isValidEmail,
  isValidUsername,
  issueFormCsrf,
  listUserApiKeys,
  normalizeIpKey,
  peekEmailVerificationToken,
  randomToken,
  readBoundedForm,
  resetPasswordWithTokenAtomic,
  revokeAllUserSessions,
  revokeApiKey,
  safeNextPage,
  verifyFormCsrf,
  verifyPassword,
} from '../lib/auth';
import { sendPasswordResetEmail, sendVerificationEmail } from '../lib/email';
import { withdrawPaper } from '../db/papers';
import {
  renderChangePasswordPage,
  renderLoginPage,
  renderLostPasswordPage,
  renderProfileEditPage,
  renderRegisterPage,
  renderResetPasswordPage,
  renderUserDashboardPage,
  renderVerifyEmailConfirmPage,
} from '../templates/auth';
import { renderErrorPage } from '../templates/info';
import { paperLabel } from '../lib/ids';

export const authRoutes = new Hono<{ Bindings: Env }>();

authRoutes.get('/login', async (c) => {
  const origin = new URL(c.req.url).origin;
  const nextPage = safeNextPage(c.req.query('next') ?? c.req.query('next_page'), origin);
  const session = await getSession(c);
  if (session) return c.redirect(nextPage);
  const csrfToken = await issueFormCsrf(c);
  const notice = c.req.query('logged_out')
    ? 'You have been logged out of AI-RXIV.'
    : c.req.query('password_reset')
    ? 'Your password has been reset. Please log in with your new password.'
    : c.req.query('email_verified')
    ? 'Your email address has been verified. Please log in to continue.'
    : undefined;
  return c.html(renderLoginPage({ csrfToken, nextPage, notice, session: null }));
});

authRoutes.get('/user/login', (c) => c.redirect(`/login${new URL(c.req.url).search}`));

authRoutes.post('/login', async (c) => {
  const origin = new URL(c.req.url).origin;
  const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
  const csrfToken = await issueFormCsrf(c);

  // Enforce IP rate limit & strict streaming body cap BEFORE parsing form or running PBKDF2!
  const ipOk = await checkRateLimit(c.env.DB, `login_ip:${ip}`, 30, 60);
  if (!ipOk) {
    return c.html(
      renderLoginPage({
        csrfToken,
        nextPage: '/user',
        error: 'Too many login attempts. Please wait a few minutes and try again.',
        session: null,
      }),
      429
    );
  }

  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  const username = String(body.username ?? '').trim().slice(0, 254);
  const password = String(body.password ?? '').slice(0, 256);
  const nextPage = safeNextPage(String(body.next_page ?? '/user'), origin);
  const submittedCsrf = String(body.csrf_token ?? '');

  // Key per-account rate limit on (account + IP) so third parties cannot remotely lock out a known username
  const acctOk = await checkRateLimit(c.env.DB, `login_acct:${username.toLowerCase()}:${ip}`, 10, 300);
  if (!acctOk) {
    return c.html(
      renderLoginPage({
        csrfToken,
        nextPage,
        username,
        error: 'Too many login attempts. Please wait a few minutes and try again.',
        session: null,
      }),
      429
    );
  }

  if (!verifyFormCsrf(c, submittedCsrf)) {
    return c.html(
      renderLoginPage({
        csrfToken,
        nextPage,
        username,
        error: 'Security token expired. Please submit the login form again.',
        session: null,
      }),
      403
    );
  }

  // Disambiguate email vs username cleanly (since usernames never contain '@')
  const isEmailLogin = username.includes('@');
  const user = await c.env.DB.prepare(
    isEmailLogin ? `SELECT * FROM users WHERE email = ?` : `SELECT * FROM users WHERE username = ?`
  )
    .bind(isEmailLogin ? username.toLowerCase() : username)
    .first<UserRow>();

  if (!user || !(await verifyPassword(password, user.password_hash, user.password_salt))) {
    return c.html(
      renderLoginPage({
        csrfToken,
        nextPage,
        username,
        error: 'Invalid username/e-mail or password.',
        session: null,
      }),
      401
    );
  }

  const created = await createSession(c, user);
  if (!created) {
    return c.html(
      renderLoginPage({
        csrfToken,
        nextPage,
        username,
        error: 'Credentials were updated during sign-in. Please log in again.',
        session: null,
      }),
      409
    );
  }
  return c.redirect(nextPage);
});

// CSRF-safe POST logout (GET /logout redirects to /user instead of silently logging out via CSRF!)
authRoutes.get('/logout', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  return c.redirect('/user');
});

authRoutes.post('/logout', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }
  await destroySession(c);
  return c.redirect('/login?logged_out=1');
});

authRoutes.get('/user/register', async (c) => {
  const session = await getSession(c);
  if (session) return c.redirect('/user');
  const csrfToken = await issueFormCsrf(c);
  return c.html(renderRegisterPage({ csrfToken, session: null }));
});

authRoutes.get('/register', (c) => c.redirect('/user/register'));

authRoutes.post('/user/register', async (c) => {
  const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
  const origin = c.env.PUBLIC_ORIGIN || new URL(c.req.url).origin;
  const csrfToken = await issueFormCsrf(c);

  // Enforce atomic rate limit BEFORE parsing/hashing
  const regAllowed = await checkRateLimit(c.env.DB, `reg_ip:${ip}`, 10, 300);
  if (!regAllowed) {
    return c.html(
      renderRegisterPage({ csrfToken, error: 'Too many registration attempts. Please try again later.', session: null }),
      429
    );
  }

  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  const values: Record<string, string> = {
    email: String(body.email ?? '').trim().toLowerCase().slice(0, 254),
    username: String(body.username ?? '').trim().slice(0, 20),
    first_name: String(body.first_name ?? '').trim().slice(0, 80),
    last_name: String(body.last_name ?? '').trim().slice(0, 80),
    affiliation: String(body.affiliation ?? '').trim().slice(0, 160),
    career_status: String(body.career_status ?? 'Researcher').trim().slice(0, 40),
    default_category: String(body.default_category ?? 'cs.AI').trim().slice(0, 32),
    orcid: String(body.orcid ?? '').trim().slice(0, 32),
  };
  const password = String(body.password ?? '');
  const confirm = String(body._password ?? '');
  const submittedCsrf = String(body.csrf_token ?? '');

  if (!verifyFormCsrf(c, submittedCsrf)) {
    return c.html(
      renderRegisterPage({ csrfToken, values, error: 'Security token expired. Please try again.', session: null }),
      403
    );
  }

  if (!isValidEmail(values.email)) {
    return c.html(
      renderRegisterPage({ csrfToken, values, error: 'Please provide a valid e-mail address.', session: null }),
      400
    );
  }

  if (!isValidUsername(values.username)) {
    return c.html(
      renderRegisterPage({
        csrfToken,
        values,
        error: 'Username must be 3–20 characters using only letters, digits, hyphens, or underscores.',
        session: null,
      }),
      400
    );
  }

  if (!values.first_name || !values.last_name) {
    return c.html(
      renderRegisterPage({ csrfToken, values, error: 'First name and last name are required.', session: null }),
      400
    );
  }

  if (password.length < 8 || password.length > 256) {
    return c.html(
      renderRegisterPage({ csrfToken, values, error: 'Password must be between 8 and 256 characters long.', session: null }),
      400
    );
  }

  if (password !== confirm) {
    return c.html(
      renderRegisterPage({ csrfToken, values, error: 'Passwords do not match.', session: null }),
      400
    );
  }

  const existing = await c.env.DB.prepare(
    `SELECT id FROM users WHERE username = ? OR email = ?`
  )
    .bind(values.username, values.email)
    .first<{ id: string }>();

  if (existing) {
    return c.html(
      renderRegisterPage({
        csrfToken,
        values,
        error: 'An account with that username or email already exists.',
        session: null,
      }),
      409
    );
  }

  const userId = `usr_${randomToken(12)}`;
  const { hash, salt } = await hashPassword(password);

  // Explicit least-privilege defaults: email_verified = 0, is_endorser = 0
  try {
    await c.env.DB.prepare(
      `INSERT INTO users (
         id, username, email, password_hash, password_salt, role,
         first_name, last_name, affiliation, career_status, default_category, orcid,
         is_endorser, email_verified
       ) VALUES (?, ?, ?, ?, ?, 'user', ?, ?, ?, ?, ?, ?, 0, 0)`
    )
      .bind(
        userId,
        values.username,
        values.email,
        hash,
        salt,
        values.first_name,
        values.last_name,
        values.affiliation,
        values.career_status,
        values.default_category,
        values.orcid
      )
      .run();
  } catch (err) {
    if (String(err).includes('UNIQUE')) {
      return c.html(
        renderRegisterPage({
          csrfToken,
          values,
          error: 'An account with that username or email already exists.',
          session: null,
        }),
        409
      );
    }
    throw err;
  }

  const user = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
    .bind(userId)
    .first<UserRow>();

  const verifyToken = await createEmailVerificationToken(c.env, userId, values.email);
  let mailResult: { sent: boolean; devLink?: string } = { sent: false };
  const emailBudgetOk = await checkRateLimit(c.env.DB, `verify_email:${values.email}`, 3, 3600);
  if (emailBudgetOk) {
    mailResult = await sendVerificationEmail(c.env, {
      to: values.email,
      username: values.username,
      origin,
      rawToken: verifyToken,
      callerIp: c.req.header('cf-connecting-ip') ?? 'local',
    });
  }

  if (user) {
    await createSession(c, user);
  }

  // Only surface dev verification link header in non-production environments
  if (mailResult.devLink && c.env.ENVIRONMENT !== 'production') {
    c.header('X-Dev-Verify-Link', mailResult.devLink);
  }
  return c.redirect('/user?registered=1');
});

// Read-only Email Verification Confirmation Page (never mutates on GET; requires matching signed-in user!)
authRoutes.get('/user/verify_email', async (c) => {
  const token = c.req.query('token') ?? '';
  const session = await getSession(c);
  if (!session) {
    const nextUrl = `/user/verify_email?token=${encodeURIComponent(token)}`;
    return c.redirect(`/login?next_page=${encodeURIComponent(nextUrl)}`);
  }

  const peek = await peekEmailVerificationToken(c.env, token);
  if (!peek || peek.userId !== session.userId) {
    return c.html(
      renderErrorPage({
        status: 400,
        heading: 'Invalid, Expired, or Account-Mismatched Verification Link',
        message:
          'This email verification link is invalid, expired, already used, or belongs to a different account. Sign in to the matching account or request a fresh verification email from your dashboard.',
        session,
      }),
      400
    );
  }

  return c.html(
    renderVerifyEmailConfirmPage({
      session,
      token,
      email: peek.email,
    })
  );
});

// Single-use Email Verification Confirmation (POST + CSRF + matching authenticated user)
authRoutes.post('/user/verify_email', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }

  const token = String(body.token ?? '');
  const consumed = await consumeEmailVerificationToken(c.env, token, session.userId);
  if (!consumed) {
    return c.html(
      renderErrorPage({
        status: 400,
        heading: 'Invalid or Expired Verification Link',
        message:
          'This email verification link is invalid, expired, already used, or belongs to a different account. You can request a fresh verification email from your account dashboard.',
        session,
      }),
      400
    );
  }

  return c.redirect('/user?email_verified=1');
});

// Resend Email Verification (POST + CSRF + Atomic Rate Limit)
authRoutes.post('/user/resend_verification', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }

  const allowed = await checkRateLimit(c.env.DB, `verify_resend:${session.userId}`, 5, 600);
  if (!allowed) {
    return c.redirect('/user?verify_throttled=1');
  }

  const user = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
    .bind(session.userId)
    .first<UserRow>();
  if (!user) return c.redirect('/login');
  if (user.email_verified === 1) {
    return c.redirect('/user?email_verified=1');
  }

  const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
  const origin = c.env.PUBLIC_ORIGIN || new URL(c.req.url).origin;
  const rawToken = await createEmailVerificationToken(c.env, user.id, user.email);
  const mailResult = await sendVerificationEmail(c.env, {
    to: user.email,
    username: user.username,
    origin,
    rawToken,
    callerIp: c.req.header('cf-connecting-ip') ?? 'local',
  });

  if (mailResult.devLink && c.env.ENVIRONMENT !== 'production') {
    const [subsRes, papersRes, sessionsRes, apiKeys] = await Promise.all([
      c.env.DB.prepare(`SELECT * FROM submissions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50`)
        .bind(user.id)
        .all<SubmissionRow>(),
      c.env.DB.prepare(`SELECT * FROM papers WHERE submitter_user_id = ? ORDER BY submitted_at DESC LIMIT 50`)
        .bind(user.id)
        .all<PaperRow>(),
      c.env.DB.prepare(
        `SELECT id, user_agent, ip_prefix, created_at, expires_at_ms
         FROM sessions WHERE user_id = ? AND expires_at_ms > ?
         ORDER BY created_at DESC LIMIT 20`
      )
        .bind(user.id, Date.now())
        .all<{ id: string; user_agent: string; ip_prefix: string; created_at: string; expires_at_ms: number }>(),
      listUserApiKeys(c.env, user.id),
    ]);
    return c.html(
      renderUserDashboardPage({
        user,
        submissions: subsRes.results ?? [],
        publishedPapers: papersRes.results ?? [],
        activeSessions: sessionsRes.results ?? [],
        apiKeys,
        session,
        notice: 'A fresh verification token has been generated.',
        devVerifyLink: mailResult.devLink,
      })
    );
  }

  if (!mailResult.sent) {
    console.error('[verification delivery failed]', {
      providerConfigured: Boolean(c.env.RESEND_API_KEY),
      error: mailResult.error,
    });
    return c.redirect(c.env.RESEND_API_KEY ? '/user?verify_throttled=1' : '/user?verification_failed=1');
  }

  return c.redirect('/user?verification_sent=1');
});

// Real Tokenized Password Reset Flow
authRoutes.get('/user/lost_password', async (c) => {
  const session = await getSession(c);
  const csrfToken = await issueFormCsrf(c);
  return c.html(renderLostPasswordPage({ csrfToken, session }));
});

authRoutes.post('/user/lost_password', async (c) => {
  const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
  const origin = c.env.PUBLIC_ORIGIN || new URL(c.req.url).origin;
  const session = await getSession(c);
  const csrfToken = await issueFormCsrf(c);

  const allowed = await checkRateLimit(c.env.DB, `reset_ip:${ip}`, 10, 300);
  if (!allowed) {
    return c.html(
      renderLostPasswordPage({
        csrfToken,
        session,
        error: 'Too many reset requests. Please try again later.',
      }),
      429
    );
  }

  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!verifyFormCsrf(c, String(body.csrf_token ?? ''))) {
    return c.html(
      renderLostPasswordPage({ csrfToken, session, error: 'Security token expired. Please submit again.' }),
      403
    );
  }

  const ident = String(body.email ?? '').trim().slice(0, 254);
  const isEmail = ident.includes('@');
  const user = await c.env.DB.prepare(
    isEmail
      ? `SELECT id, username, email, email_verified FROM users WHERE email = ?`
      : `SELECT id, username, email, email_verified FROM users WHERE username = ?`
  )
    .bind(isEmail ? ident.toLowerCase() : ident)
    .first<{ id: string; username: string; email: string; email_verified: number }>();

  let devResetLink: string | undefined;
  if (user) {
    // 15-min spacing + per-IP daily + verified-vs-unverified global pools enforced atomically inside sendPasswordResetEmail
    const rawToken = await createPasswordResetToken(c.env, user.id);
    const mailResult = await sendPasswordResetEmail(c.env, {
      to: user.email,
      username: user.username,
      origin,
      rawToken,
      verifiedRecipient: user.email_verified === 1,
      callerIp: c.req.header('cf-connecting-ip') ?? 'local',
    });
    if (mailResult.devLink && c.env.ENVIRONMENT !== 'production') {
      devResetLink = mailResult.devLink;
    } else if (!mailResult.sent && c.env.ENVIRONMENT === 'production') {
      console.error('[ai-rxiv email ALERT] Password reset dispatch failed in production:', mailResult.error || 'provider unconfigured');
    }
  }

  return c.html(
    renderLostPasswordPage({
      csrfToken,
      session,
      message:
        'If an account matches that username or e-mail address, a single-use password reset link (valid for 30 minutes) has been dispatched.',
      devResetLink,
    })
  );
});

authRoutes.get('/user/reset_password', async (c) => {
  const session = await getSession(c);
  const csrfToken = await issueFormCsrf(c);
  const token = c.req.query('token') ?? '';
  return c.html(renderResetPasswordPage({ csrfToken, token, session }));
});

authRoutes.post('/user/reset_password', async (c) => {
  const ip = normalizeIpKey(c.req.header('cf-connecting-ip') ?? 'local');
  const session = await getSession(c);
  const csrfToken = await issueFormCsrf(c);

  const allowed = await checkRateLimit(c.env.DB, `reset_submit_ip:${ip}`, 15, 300);
  if (!allowed) {
    return c.html(
      renderResetPasswordPage({ csrfToken, token: '', error: 'Too many attempts. Please try again later.', session }),
      429
    );
  }

  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  const token = String(body.token ?? '').trim();
  const password = String(body.password ?? '');
  const confirm = String(body._password ?? '');

  if (!verifyFormCsrf(c, String(body.csrf_token ?? ''))) {
    return c.html(renderResetPasswordPage({ csrfToken, token, error: 'Security token expired.', session }), 403);
  }
  if (password.length < 8 || password.length > 256 || password !== confirm) {
    return c.html(
      renderResetPasswordPage({
        csrfToken,
        token,
        error: 'Password must be 8–256 characters and match confirmation.',
        session,
      }),
      400
    );
  }

  // Fast pre-check before PBKDF2, then hash FIRST, then consume token + rotate + revoke sessions & API keys in ONE atomic transaction!
  if (!(await isPasswordResetTokenValid(c.env, token))) {
    return c.html(
      renderResetPasswordPage({
        csrfToken,
        token: '',
        error: 'Reset link is invalid, expired, or has already been used.',
        session,
      }),
      400
    );
  }

  const { hash, salt } = await hashPassword(password);
  const resetRes = await resetPasswordWithTokenAtomic(c.env, token, hash, salt);
  if (!resetRes.ok) {
    return c.html(
      renderResetPasswordPage({
        csrfToken,
        token: '',
        error: 'Reset link is invalid, expired, or has already been used.',
        session,
      }),
      400
    );
  }
  return c.redirect('/login?password_reset=1');
});

// User Dashboard (Profile, Email Verification, Submissions, Owned Papers with Replace/Withdraw, Active Sessions)
authRoutes.get('/user', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login?next=/user');

  const user = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
    .bind(session.userId)
    .first<UserRow>();

  if (!user) {
    await destroySession(c);
    return c.redirect('/login');
  }

  const [subsRes, papersRes, sessionsRes, apiKeys] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM submissions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50`)
      .bind(user.id)
      .all<SubmissionRow>(),
    c.env.DB.prepare(`SELECT * FROM papers WHERE submitter_user_id = ? ORDER BY submitted_at DESC LIMIT 50`)
      .bind(user.id)
      .all<PaperRow>(),
    c.env.DB.prepare(
      `SELECT id, user_agent, ip_prefix, created_at, expires_at_ms
       FROM sessions WHERE user_id = ? AND expires_at_ms > ?
       ORDER BY created_at DESC LIMIT 20`
    )
      .bind(user.id, Date.now())
      .all<{ id: string; user_agent: string; ip_prefix: string; created_at: string; expires_at_ms: number }>(),
    listUserApiKeys(c.env, user.id),
  ]);

  const notice = c.req.query('registered')
    ? 'Welcome to AI-RXIV! Your account has been created. Please verify your email address when convenient.'
    : c.req.query('email_verified')
    ? 'Your email address has been verified.'
    : c.req.query('verification_failed')
    ? 'We could not send your verification email right now. Please try again later.'
    : c.req.query('verification_sent')
    ? 'A verification email has been sent to your registered address.'
    : c.req.query('verify_required')
    ? 'Please verify your email address before submitting papers.'
    : c.req.query('verify_throttled')
    ? 'Too many verification email requests. Please wait a few minutes before retrying.'
    : c.req.query('updated')
    ? 'Your account information has been updated.'
    : c.req.query('password_changed')
    ? 'Your password has been updated and all other sessions were signed out.'
    : c.req.query('sessions_revoked')
    ? 'All other active sessions have been signed out.'
    : c.req.query('key_revoked')
    ? 'API key has been revoked immediately.'
    : c.req.query('withdrawn')
    ? `Article ${paperLabel(c.req.query('withdrawn') ?? '')} has been withdrawn.`
    : undefined;

  return c.html(
    renderUserDashboardPage({
      user,
      submissions: subsRes.results ?? [],
      publishedPapers: papersRes.results ?? [],
      activeSessions: sessionsRes.results ?? [],
      apiKeys,
      session,
      notice,
    })
  );
});

// Create Personal Bearer API Key for AI Agents / Programmatic Submissions
authRoutes.post('/user/api-keys', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }
  const keyName = String(body.key_name ?? 'Agent API Key').trim().slice(0, 80) || 'Agent API Key';
  const existingKeys = await listUserApiKeys(c.env, session.userId);
  if (existingKeys.length >= 20) {
    return c.text('Maximum of 20 active API keys reached; revoke an unused key first.', 400);
  }
  const created = await createApiKey(c.env, session.userId, session.sessionId, keyName);
  if (!created) {
    return c.redirect('/login');
  }

  const user = (await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(session.userId).first<UserRow>())!;
  const [subsRes, papersRes, sessionsRes, apiKeys] = await Promise.all([
    c.env.DB.prepare(`SELECT * FROM submissions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50`).bind(user.id).all<SubmissionRow>(),
    c.env.DB.prepare(`SELECT * FROM papers WHERE submitter_user_id = ? ORDER BY submitted_at DESC LIMIT 50`).bind(user.id).all<PaperRow>(),
    c.env.DB.prepare(
      `SELECT id, user_agent, ip_prefix, created_at, expires_at_ms FROM sessions WHERE user_id = ? AND expires_at_ms > ? ORDER BY created_at DESC LIMIT 20`
    ).bind(user.id, Date.now()).all<{ id: string; user_agent: string; ip_prefix: string; created_at: string; expires_at_ms: number }>(),
    listUserApiKeys(c.env, user.id),
  ]);

  return c.html(
    renderUserDashboardPage({
      user,
      submissions: subsRes.results ?? [],
      publishedPapers: papersRes.results ?? [],
      activeSessions: sessionsRes.results ?? [],
      apiKeys,
      session,
      notice: `API key "${keyName}" created! Copy it now — it will never be shown again.`,
      newlyCreatedApiKey: created.rawKey,
    })
  );
});

// Revoke Personal Bearer API Key
authRoutes.post('/user/api-keys/:id/revoke', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }
  await revokeApiKey(c.env, session.userId, c.req.param('id'));
  return c.redirect('/user?key_revoked=1');
});

authRoutes.get('/user/profile', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login?next=/user/profile');

  const user = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
    .bind(session.userId)
    .first<UserRow>();
  if (!user) return c.redirect('/login');

  return c.html(renderProfileEditPage({ user, session }));
});

authRoutes.post('/user/profile', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');

  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }

  await c.env.DB.prepare(
    `UPDATE users
     SET first_name = ?, last_name = ?, affiliation = ?, country = ?, home_page = ?, orcid = ?, default_category = ?, updated_at = datetime('now')
     WHERE id = ?`
  )
    .bind(
      String(body.first_name ?? '').trim().slice(0, 80),
      String(body.last_name ?? '').trim().slice(0, 80),
      String(body.affiliation ?? '').trim().slice(0, 160),
      String(body.country ?? '').trim().slice(0, 80),
      String(body.home_page ?? '').trim().slice(0, 250),
      String(body.orcid ?? '').trim().slice(0, 32),
      String(body.default_category ?? 'cs.AI').trim().slice(0, 32),
      session.userId
    )
    .run();

  return c.redirect('/user?updated=1');
});

// Change Password (verifies current password + revokes all other sessions)
authRoutes.get('/user/password', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login?next=/user/password');
  return c.html(renderChangePasswordPage({ session }));
});

authRoutes.post('/user/password', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }

  const currentPassword = String(body.current_password ?? '').slice(0, 256);
  const newPassword = String(body.new_password ?? '');
  const confirmPassword = String(body.confirm_password ?? '');

  const user = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
    .bind(session.userId)
    .first<UserRow>();
  if (!user || !(await verifyPassword(currentPassword, user.password_hash, user.password_salt))) {
    return c.html(renderChangePasswordPage({ session, error: 'Current password is incorrect.' }), 401);
  }

  if (newPassword.length < 8 || newPassword.length > 256 || newPassword !== confirmPassword) {
    return c.html(
      renderChangePasswordPage({ session, error: 'New password must be 8–256 characters and match confirmation.' }),
      400
    );
  }

  const expectedCredVer = Number(user.credential_version ?? 1);
  const { hash, salt } = await hashPassword(newPassword);
  // Guarded atomic transaction: requires credential_version unchanged since verification!
  const changed = await changePasswordGuardedAtomic(c.env, session.userId, expectedCredVer, hash, salt, session.sessionId);
  if (!changed) {
    return c.html(
      renderChangePasswordPage({
        session,
        error: 'Account credentials were updated concurrently. Please sign in again.',
      }),
      409
    );
  }
  return c.redirect('/user?password_changed=1');
});

// Revoke all other active sessions
authRoutes.post('/user/sessions/revoke-others', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }
  await revokeAllUserSessions(c.env, session.userId, session.sessionId);
  return c.redirect('/user?sessions_revoked=1');
});

// Withdraw an owned paper
authRoutes.post('/user/withdraw/:id{.+}', async (c) => {
  const session = await getSession(c);
  if (!session) return c.redirect('/login');
  const parsedBody = await readBoundedForm(c, 16_384);
  if (!parsedBody.ok) return c.text('Request body too large', 413);
  const body = parsedBody.data;
  if (!constantTimeEqual(String(body.csrf_token ?? ''), session.csrfToken)) {
    return c.text('Invalid CSRF token', 403);
  }
  const paperId = c.req.param('id');
  const reason = String(body.reason ?? 'Withdrawn by author.');
  const ok = await withdrawPaper(c.env, paperId, session.userId, session.role === 'admin', reason);
  if (!ok) return c.text('Paper not found or not owned by your account', 404);
  return c.redirect(`/user?withdrawn=${encodeURIComponent(paperId)}`);
});
