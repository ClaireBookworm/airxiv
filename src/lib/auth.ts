import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Env, SessionData, UserRow } from '../types';

const SESSION_COOKIE = 'airxiv_session';
const CSRF_COOKIE = 'airxiv_csrf';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const PBKDF2_ITERATIONS = 100_000;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array {
  const arr = new Uint8Array(hex.length / 2);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return arr;
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export async function sha256String(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return toHex(new Uint8Array(digest));
}

/**
 * Strictly bounded stream reader (handles missing Content-Length / chunked bodies).
 * Aborts immediately before exceeding maxBytes so large payloads can never OOM the 128 MB isolate.
 */
export async function readBoundedText(
  req: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; status: 413 }> {
  const cl = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(cl) && cl > maxBytes) {
    return { ok: false, status: 413 };
  }
  const stream = req.body;
  if (!stream) return { ok: true, text: '' };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    merged.set(ch, offset);
    offset += ch.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
}

export async function readBoundedForm(
  c: Context<{ Bindings: Env }>,
  maxBytes = 16_384
): Promise<{ ok: true; data: Record<string, string> } | { ok: false; status: 413 }> {
  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    const cl = Number(c.req.header('content-length') ?? '0');
    if (!Number.isFinite(cl) || cl <= 0 || cl > maxBytes) {
      return { ok: false, status: 413 };
    }
    const raw = await readBoundedText(c.req.raw, maxBytes);
    if (!raw.ok) return raw;
    // Parse multipart using a fresh Request on the already-bounded text
    const fd = await new Request(c.req.url, {
      method: 'POST',
      headers: { 'Content-Type': c.req.header('content-type') ?? '' },
      body: raw.text,
    }).formData();
    const out: Record<string, string> = {};
    fd.forEach((v, k) => {
      if (typeof v === 'string' && !(k in out)) out[k] = v;
    });
    return { ok: true, data: out };
  }
  const raw = await readBoundedText(c.req.raw, maxBytes);
  if (!raw.ok) return raw;
  const params = new URLSearchParams(raw.text);
  const out: Record<string, string> = {};
  params.forEach((v, k) => {
    if (!(k in out)) out[k] = v;
  });
  return { ok: true, data: out };
}

export async function readBoundedJson<T>(
  c: Context<{ Bindings: Env }>,
  maxBytes = 65_536
): Promise<{ ok: true; data: T } | { ok: false; status: 400 | 413 }> {
  const raw = await readBoundedText(c.req.raw, maxBytes);
  if (!raw.ok) return { ok: false, status: 413 };
  try {
    const parsed = JSON.parse(raw.text || '{}') as T;
    if (!parsed || typeof parsed !== 'object') return { ok: false, status: 400 };
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, status: 400 };
  }
}

export function isValidUsername(username: string): boolean {
  // Strictly disallow '@' and whitespace so usernames can NEVER shadow another user's email
  return /^[A-Za-z0-9_-]{3,20}$/.test(username);
}

export function isValidEmail(email: string): boolean {
  return /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/.test(email) && email.length <= 254;
}

export function safeNextPage(raw: string | undefined, requestOrigin: string): string {
  if (!raw) return '/user';
  // Reject backslashes, control characters, and scheme-relative URLs
  if (raw.includes('\\') || /[\x00-\x1f\x7f]/.test(raw)) return '/user';
  if (!raw.startsWith('/') || raw.startsWith('//')) return '/user';
  try {
    const resolved = new URL(raw, requestOrigin);
    if (resolved.origin !== requestOrigin) return '/user';
    const out = resolved.pathname + resolved.search + resolved.hash;
    if (!out.startsWith('/') || out.startsWith('//')) return '/user';
    return out;
  } catch {
    return '/user';
  }
}

export async function hashPassword(password: string, existingSalt?: string): Promise<{ hash: string; salt: string }> {
  const salt = existingSalt ?? randomToken(16);
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fromHex(salt),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return { hash: toHex(new Uint8Array(derived)), salt };
}

export async function verifyPassword(password: string, storedHash: string, salt: string): Promise<boolean> {
  const { hash } = await hashPassword(password, salt);
  return constantTimeEqual(hash, storedHash);
}

export async function createSession(
  c: Context<{ Bindings: Env }>,
  user: UserRow
): Promise<SessionData | null> {
  const sessionId = randomToken(32);
  const csrfToken = randomToken(24);
  const expiresAtMs = Date.now() + SESSION_TTL_SECONDS * 1000;
  const ua = (c.req.header('user-agent') ?? '').slice(0, 200);
  const ip = (c.req.header('cf-connecting-ip') ?? 'local').slice(0, 45);
  const credVer = Number(user.credential_version ?? 1);

  // Atomically verify credential_version has not rotated while PBKDF2 ran!
  const inserted = await c.env.DB.prepare(
    `INSERT INTO sessions (id, user_id, credential_version, csrf_token, user_agent, ip_prefix, expires_at_ms)
     SELECT ?, id, credential_version, ?, ?, ?, ?
     FROM users
     WHERE id = ? AND credential_version = ?
     RETURNING id`
  )
    .bind(sessionId, csrfToken, ua, ip, expiresAtMs, user.id, credVer)
    .first<{ id: string }>();

  if (!inserted) {
    return null;
  }

  const data: SessionData = {
    sessionId,
    userId: user.id,
    username: user.username,
    email: user.email,
    role: user.role || 'user',
    firstName: user.first_name,
    lastName: user.last_name,
    emailVerified: user.email_verified === 1,
    csrfToken,
    expiresAtMs,
  };

  await c.env.SESSIONS_KV.put(`session:${sessionId}`, JSON.stringify(data), {
    expirationTtl: SESSION_TTL_SECONDS,
  }).catch(() => {});

  const isHttps = new URL(c.req.url).protocol === 'https:';
  setCookie(c, SESSION_COOKIE, sessionId, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps,
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });

  return data;
}

/**
 * Strongly consistent session authentication:
 * - Anonymous visitors (no cookie) incur 0 KV and 0 D1 calls.
 * - Authenticated cookies check BOTH the KV revocation tombstone (`revoked:{id}`)
 *   AND the authoritative D1 `sessions` row (verifying epoch-ms expiry AND `credential_version`),
 *   so KV eventual consistency or concurrent password rotation can NEVER resurrect a revoked session.
 */
export async function getSession(c: Context<{ Bindings: Env }>): Promise<SessionData | null> {
  const sessionId = getCookie(c, SESSION_COOKIE);
  if (!sessionId || sessionId.length < 32) return null;

  const now = Date.now();

  const [revoked, row] = await Promise.all([
    c.env.SESSIONS_KV.get(`revoked:${sessionId}`).catch(() => null),
    c.env.DB.prepare(
      `SELECT s.id, s.user_id, s.csrf_token, s.expires_at_ms,
              u.username, u.email, u.role, u.first_name, u.last_name, u.email_verified
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = ? AND s.expires_at_ms > ? AND s.credential_version = u.credential_version`
    )
      .bind(sessionId, now)
      .first<{
        id: string;
        user_id: string;
        csrf_token: string;
        expires_at_ms: number;
        username: string;
        email: string;
        role: string;
        first_name: string;
        last_name: string;
        email_verified: number;
      }>(),
  ]);

  if (revoked || !row) {
    return null;
  }

  return {
    sessionId: row.id,
    userId: row.user_id,
    username: row.username,
    email: row.email,
    role: row.role || 'user',
    firstName: row.first_name,
    lastName: row.last_name,
    emailVerified: row.email_verified === 1,
    csrfToken: row.csrf_token,
    expiresAtMs: Number(row.expires_at_ms),
  };
}

export async function destroySession(c: Context<{ Bindings: Env }>): Promise<void> {
  const sessionId = getCookie(c, SESSION_COOKIE);
  if (sessionId) {
    await Promise.all([
      c.env.SESSIONS_KV.put(`revoked:${sessionId}`, '1', { expirationTtl: SESSION_TTL_SECONDS }),
      c.env.SESSIONS_KV.delete(`session:${sessionId}`),
      c.env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(sessionId).run(),
    ]);
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
}

export async function revokeAllUserSessions(
  env: Env,
  userId: string,
  exceptSessionId?: string
): Promise<number> {
  // Authoritative D1 delete FIRST (getSession always checks D1 sessions + credential_version!).
  // Cap best-effort KV cleanup to 50 recent sessions so large histories never exhaust subrequests or block revocation!
  const recentRows = await env.DB.prepare(
    exceptSessionId
      ? `SELECT id FROM sessions WHERE user_id = ? AND id != ? ORDER BY created_at DESC LIMIT 50`
      : `SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`
  )
    .bind(...(exceptSessionId ? [userId, exceptSessionId] : [userId]))
    .all<{ id: string }>();

  const delRes = await env.DB.prepare(
    exceptSessionId
      ? `DELETE FROM sessions WHERE user_id = ? AND id != ?`
      : `DELETE FROM sessions WHERE user_id = ?`
  )
    .bind(...(exceptSessionId ? [userId, exceptSessionId] : [userId]))
    .run();

  const ids = (recentRows.results ?? []).map((r) => r.id);
  if (ids.length > 0) {
    await Promise.all(ids.map((id) => env.SESSIONS_KV.delete(`session:${id}`).catch(() => {})));
  }
  return Number(delRes.meta?.changes ?? ids.length);
}

/**
 * Atomic password reset by token:
 * Hash is computed BEFORE calling this function. In ONE guarded D1 transaction,
 * verifies the token is still unused & unexpired, updates password, increments
 * BOTH `credential_version` AND `recovery_version`, burns all reset tokens,
 * deletes ALL active sessions, AND revokes ALL personal API keys!
 */
export async function resetPasswordWithTokenAtomic(
  env: Env,
  rawToken: string,
  newHash: string,
  newSalt: string
): Promise<{ ok: boolean; userId?: string }> {
  if (!rawToken || rawToken.length < 32) return { ok: false };
  const tokenHash = await sha256String(rawToken);
  const now = Date.now();

  const tokenRow = await env.DB.prepare(
    `SELECT user_id FROM password_reset_tokens WHERE token_hash = ? AND used = 0 AND expires_at_ms > ?`
  )
    .bind(tokenHash, now)
    .first<{ user_id: string }>();
  if (!tokenRow) return { ok: false };

  const userId = tokenRow.user_id;
  // Cap KV cache hint scan to 50 rows; authoritative D1 transaction executes immediately regardless of history size!
  const sessRows = await env.DB.prepare(`SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`)
    .bind(userId)
    .all<{ id: string }>();

  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE users
       SET password_hash = ?, password_salt = ?,
           credential_version = credential_version + 1,
           recovery_version = recovery_version + 1,
           updated_at = datetime('now')
       WHERE id = ?
         AND EXISTS (
           SELECT 1 FROM password_reset_tokens
           WHERE token_hash = ? AND user_id = ? AND used = 0 AND expires_at_ms > ?
         )`
    ).bind(newHash, newSalt, userId, tokenHash, userId, now),
    env.DB.prepare(
      `UPDATE password_reset_tokens
       SET used = 1
       WHERE user_id = ? AND used = 0
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ? AND password_salt = ?)`
    ).bind(userId, userId, newHash, newSalt),
    env.DB.prepare(
      `DELETE FROM sessions
       WHERE user_id = ?
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ? AND password_salt = ?)`
    ).bind(userId, userId, newHash, newSalt),
    env.DB.prepare(
      `UPDATE api_keys
       SET revoked = 1
       WHERE user_id = ? AND revoked = 0
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ? AND password_salt = ?)`
    ).bind(userId, userId, newHash, newSalt),
  ]);

  if (!results[0]?.meta || results[0].meta.changes === 0) {
    return { ok: false };
  }

  const revokedIds = (sessRows.results ?? []).map((r) => r.id);
  if (revokedIds.length > 0) {
    await Promise.all(revokedIds.map((id) => env.SESSIONS_KV.delete(`session:${id}`).catch(() => {})));
  }
  return { ok: true, userId };
}

/**
 * Atomic signed-in password change guarded by `expectedCredentialVersion`:
 * If a concurrent recovery rotated credentials while PBKDF2 ran, `changes === 0`
 * and ZERO dependent writes execute!
 */
export async function changePasswordGuardedAtomic(
  env: Env,
  userId: string,
  expectedCredentialVersion: number,
  newHash: string,
  newSalt: string,
  keepSessionId: string
): Promise<boolean> {
  const rows = await env.DB.prepare(`SELECT id FROM sessions WHERE user_id = ? AND id != ? ORDER BY created_at DESC LIMIT 50`)
    .bind(userId, keepSessionId)
    .all<{ id: string }>();

  const nextVer = expectedCredentialVersion + 1;
  // Bind every dependent write to our newly generated unique (newHash, newSalt) so a competing
  // password change that also lands at credential_version = nextVer can NEVER have its session revoked by a loser!
  const ownWinGuard = `EXISTS (SELECT 1 FROM users WHERE id = ? AND credential_version = ? AND password_hash = ? AND password_salt = ?)`;
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE users
       SET password_hash = ?, password_salt = ?, credential_version = ?, recovery_version = recovery_version + 1, updated_at = datetime('now')
       WHERE id = ? AND credential_version = ?`
    ).bind(newHash, newSalt, nextVer, userId, expectedCredentialVersion),
    env.DB.prepare(
      `UPDATE password_reset_tokens
       SET used = 1
       WHERE user_id = ? AND used = 0 AND ${ownWinGuard}`
    ).bind(userId, userId, nextVer, newHash, newSalt),
    env.DB.prepare(
      `DELETE FROM sessions
       WHERE user_id = ? AND id != ? AND ${ownWinGuard}`
    ).bind(userId, keepSessionId, userId, nextVer, newHash, newSalt),
    env.DB.prepare(
      `UPDATE sessions
       SET credential_version = ?
       WHERE id = ? AND user_id = ? AND ${ownWinGuard}`
    ).bind(nextVer, keepSessionId, userId, userId, nextVer, newHash, newSalt),
  ]);

  if (!results[0]?.meta || results[0].meta.changes === 0) {
    return false;
  }

  const revokedIds = (rows.results ?? []).map((r) => r.id);
  if (revokedIds.length > 0) {
    await Promise.all(revokedIds.map((id) => env.SESSIONS_KV.delete(`session:${id}`).catch(() => {})));
  }
  return true;
}

export async function isPasswordResetTokenValid(env: Env, rawToken: string): Promise<boolean> {
  if (!rawToken || rawToken.length < 32) return false;
  const tokenHash = await sha256String(rawToken);
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM password_reset_tokens WHERE token_hash = ? AND used = 0 AND expires_at_ms > ?`
  )
    .bind(tokenHash, Date.now())
    .first<{ ok: number }>();
  return Boolean(row);
}

export async function createPasswordResetToken(env: Env, userId: string): Promise<string> {
  const rawToken = randomToken(32);
  const tokenHash = await sha256String(rawToken);
  const expiresAtMs = Date.now() + 30 * 60 * 1000; // 30 minutes
  await env.DB.prepare(
    `INSERT INTO password_reset_tokens (token_hash, user_id, expires_at_ms, used)
     VALUES (?, ?, ?, 0)`
  )
    .bind(tokenHash, userId, expiresAtMs)
    .run();
  return rawToken;
}

export async function consumePasswordResetToken(
  env: Env,
  rawToken: string
): Promise<{ userId: string } | null> {
  if (!rawToken || rawToken.length < 32) return null;
  const tokenHash = await sha256String(rawToken);
  const now = Date.now();
  const row = await env.DB.prepare(
    `UPDATE password_reset_tokens
     SET used = 1
     WHERE token_hash = ? AND used = 0 AND expires_at_ms > ?
     RETURNING user_id`
  )
    .bind(tokenHash, now)
    .first<{ user_id: string }>();
  return row ? { userId: row.user_id } : null;
}

export async function createEmailVerificationToken(
  env: Env,
  userId: string,
  email: string
): Promise<string> {
  const rawToken = randomToken(32);
  const tokenHash = await sha256String(rawToken);
  const expiresAtMs = Date.now() + 24 * 60 * 60 * 1000; // 24 hours
  await env.DB.prepare(
    `INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at_ms, used)
     VALUES (?, ?, ?, ?, 0)`
  )
    .bind(tokenHash, userId, email.toLowerCase(), expiresAtMs)
    .run();
  return rawToken;
}

export async function peekEmailVerificationToken(
  env: Env,
  rawToken: string
): Promise<{ userId: string; email: string } | null> {
  if (!rawToken || rawToken.length < 32) return null;
  const tokenHash = await sha256String(rawToken);
  const row = await env.DB.prepare(
    `SELECT user_id, email FROM email_verification_tokens
     WHERE token_hash = ? AND used = 0 AND expires_at_ms > ?`
  )
    .bind(tokenHash, Date.now())
    .first<{ user_id: string; email: string }>();
  if (!row) return null;
  return { userId: row.user_id, email: row.email };
}

export async function consumeEmailVerificationToken(
  env: Env,
  rawToken: string,
  expectedUserId: string
): Promise<{ userId: string; email: string } | null> {
  if (!rawToken || rawToken.length < 32 || !expectedUserId) return null;
  const tokenHash = await sha256String(rawToken);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT user_id, email FROM email_verification_tokens
     WHERE token_hash = ? AND user_id = ? AND used = 0 AND expires_at_ms > ?`
  )
    .bind(tokenHash, expectedUserId, now)
    .first<{ user_id: string; email: string }>();
  if (!row) return null;

  // Atomically mark token used AND verify user email in ONE guarded D1 transaction!
  const batchRes = await env.DB.batch([
    env.DB.prepare(
      `UPDATE email_verification_tokens
       SET used = 1
       WHERE token_hash = ? AND user_id = ? AND email = ? AND used = 0 AND expires_at_ms > ?`
    ).bind(tokenHash, row.user_id, row.email, now),
    env.DB.prepare(
      `UPDATE users
       SET email_verified = 1, updated_at = datetime('now')
       WHERE id = ? AND email = ?
         AND EXISTS (
           SELECT 1 FROM email_verification_tokens
           WHERE token_hash = ? AND user_id = ? AND email = ? AND used = 1
         )`
    ).bind(row.user_id, row.email, tokenHash, row.user_id, row.email),
  ]);
  if (!batchRes[0]?.meta || batchRes[0].meta.changes === 0) return null;

  return { userId: row.user_id, email: row.email };
}

/**
 * Normalize client IP address for rate-limit buckets:
 * Collapses IPv6 addresses to their /64 network prefix (first 4 hextets) so an IPv6 /64 holder
 * cannot rotate interface identifiers to bypass IP-based throttles!
 */
export function normalizeIpKey(rawIp?: string | null): string {
  const clean = (rawIp || 'unknown').trim().toLowerCase().slice(0, 64);
  if (!clean) return 'unknown';
  // Idempotent: never re-normalize an already-normalized v6 prefix key!
  if (clean.startsWith('v6:')) return clean;
  // Unwrap dotted-quad IPv4-mapped IPv6 (e.g. ::ffff:1.2.3.4) to its canonical IPv4 address
  const v4Mapped = clean.match(/^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Mapped) return v4Mapped[1];
  if (clean.includes(':')) {
    const parts = clean.split('::');
    const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
    const right = parts.length > 1 && parts[1] ? parts[1].split(':').filter(Boolean) : [];
    const missing = Math.max(0, 8 - left.length - right.length);
    const full = [...left, ...Array<string>(missing).fill('0'), ...right]
      .slice(0, 8)
      .map((h) => h.padStart(4, '0'));
    if (full.length === 8) {
      // Unwrap hex-form IPv4-mapped IPv6 (e.g. ::ffff:c000:0201 -> 192.0.2.1)
      if (
        full[0] === '0000' &&
        full[1] === '0000' &&
        full[2] === '0000' &&
        full[3] === '0000' &&
        full[4] === '0000' &&
        full[5] === 'ffff' &&
        /^[0-9a-f]{4}$/.test(full[6]) &&
        /^[0-9a-f]{4}$/.test(full[7])
      ) {
        const hi = parseInt(full[6], 16);
        const lo = parseInt(full[7], 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
      return `v6:${full.slice(0, 4).join(':')}`;
    }
  }
  return clean;
}

// Bounded isolate-local cache of already-exceeded rate-limit buckets (`bucketKey -> windowEndMs`).
// Once a bucket crosses its D1-enforced limit, subsequent rejected requests in the same window
// short-circuit in 0 D1 writes so abusive crawlers can never saturate the single D1 shard!
const blockedRateBuckets = new Map<string, number>();
const MAX_BLOCKED_BUCKETS = 10_000;

/**
 * Strongly consistent, atomic D1 rate limiter with stable per-key rows (atomic window rollover,
 * ZERO per-minute row accumulation!) and isolate-local over-limit short-circuit.
 */
export async function checkRateLimit(
  db: D1Database,
  key: string,
  limit: number,
  windowSec: number
): Promise<boolean> {
  const now = Date.now();
  const windowMs = windowSec * 1000;
  const windowId = Math.floor(now / windowMs);
  const bucketKey = `rl:${key}`;
  const windowEndMs = (windowId + 1) * windowMs;

  const cachedBlockUntil = blockedRateBuckets.get(bucketKey);
  if (cachedBlockUntil !== undefined) {
    if (now < cachedBlockUntil) return false;
    blockedRateBuckets.delete(bucketKey);
  }

  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, count, expires_at_ms)
       VALUES (?1, 1, ?2)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE WHEN rate_limits.expires_at_ms <= ?3 THEN 1 ELSE rate_limits.count + 1 END,
         expires_at_ms = CASE WHEN rate_limits.expires_at_ms <= ?3 THEN excluded.expires_at_ms ELSE rate_limits.expires_at_ms END
       RETURNING count`
    )
    .bind(bucketKey, windowEndMs, now)
    .first<{ count: number }>();

  const ok = Number(row?.count ?? 1) <= limit;
  if (!ok) {
    if (blockedRateBuckets.size >= MAX_BLOCKED_BUCKETS) {
      for (const [k, exp] of blockedRateBuckets) {
        if (exp <= now || blockedRateBuckets.size >= MAX_BLOCKED_BUCKETS) {
          blockedRateBuckets.delete(k);
          if (blockedRateBuckets.size < MAX_BLOCKED_BUCKETS * 0.8) break;
        }
      }
    }
    blockedRateBuckets.set(bucketKey, windowEndMs);
  }
  return ok;
}

/**
 * Atomic all-or-nothing multi-bucket rate limiter with stable bucket keys & atomic window rollover.
 * Reserves 1 slot in EVERY specified bucket inside a single SQLite transaction IFF ALL buckets
 * are strictly below their limits; if ANY bucket is full, ZERO buckets are incremented!
 */
export async function reserveRateLimits(
  db: D1Database,
  limits: Array<{ key: string; limit: number; windowSec: number }>
): Promise<boolean> {
  if (limits.length === 0) return true;
  const now = Date.now();
  const buckets = limits.map((item) => {
    const windowMs = item.windowSec * 1000;
    const windowId = Math.floor(now / windowMs);
    return {
      bucketKey: `rl:${item.key}`,
      limit: item.limit,
      windowEndMs: (windowId + 1) * windowMs,
    };
  });

  // Atomically seed missing buckets OR roll over expired windows to count=0 in one batch!
  const seedStmts = buckets.map((b) =>
    db
      .prepare(
        `INSERT INTO rate_limits (bucket_key, count, expires_at_ms)
         VALUES (?1, 0, ?2)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = CASE WHEN rate_limits.expires_at_ms <= ?3 THEN 0 ELSE rate_limits.count END,
           expires_at_ms = CASE WHEN rate_limits.expires_at_ms <= ?3 THEN excluded.expires_at_ms ELSE rate_limits.expires_at_ms END`
      )
      .bind(b.bucketKey, b.windowEndMs, now)
  );

  // Use explicit 1-based SQLite positional parameters (?1, ?2, ...) so parameter binding is 100% unambiguous!
  const updateBinds: (string | number)[] = [];
  const guardParts: string[] = [];
  for (const b of buckets) {
    const kIdx = updateBinds.length + 1;
    const lIdx = updateBinds.length + 2;
    updateBinds.push(b.bucketKey, b.limit);
    guardParts.push(`(SELECT count FROM rate_limits WHERE bucket_key = ?${kIdx}) < ?${lIdx}`);
  }
  const inParts: string[] = [];
  for (const b of buckets) {
    const idx = updateBinds.length + 1;
    updateBinds.push(b.bucketKey);
    inParts.push(`?${idx}`);
  }

  const updateStmt = db
    .prepare(
      `WITH allowed AS MATERIALIZED (
         SELECT 1 AS ok WHERE ${guardParts.join(' AND ')}
       )
       UPDATE rate_limits
       SET count = count + 1
       WHERE bucket_key IN (${inParts.join(', ')})
         AND EXISTS (SELECT 1 FROM allowed)`
    )
    .bind(...updateBinds);

  const res = await db.batch([...seedStmts, updateStmt]);
  const updateMeta = res[res.length - 1]?.meta;
  return Number(updateMeta?.changes ?? 0) === buckets.length;
}

export async function issueFormCsrf(c: Context<{ Bindings: Env }>): Promise<string> {
  const existing = getCookie(c, CSRF_COOKIE);
  if (existing && existing.length >= 32) return existing;
  const token = randomToken(24);
  const isHttps = new URL(c.req.url).protocol === 'https:';
  setCookie(c, CSRF_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps,
    path: '/',
    maxAge: 60 * 60 * 4,
  });
  return token;
}

export function verifyFormCsrf(c: Context<{ Bindings: Env }>, submittedToken: string | undefined): boolean {
  const cookieToken = getCookie(c, CSRF_COOKIE);
  if (!cookieToken || !submittedToken) return false;
  return constantTimeEqual(cookieToken, submittedToken);
}

/**
 * Strict CSRF protection for cookie-authenticated API mutations:
 * 1. If Origin or Referer is present, it MUST strictly match request origin.
 * 2. Explicit X-CSRF-Token header MUST match session.csrfToken in constant time.
 */
export function verifyApiCsrf(c: Context<{ Bindings: Env }>, session: SessionData): boolean {
  const reqOrigin = new URL(c.req.url).origin;
  const origin = c.req.header('origin');
  if (origin && origin !== reqOrigin) {
    return false;
  }
  if (!origin) {
    const referer = c.req.header('referer');
    if (referer) {
      try {
        if (new URL(referer).origin !== reqOrigin) return false;
      } catch {
        return false;
      }
    }
  }
  const hdrToken = c.req.header('x-csrf-token');
  if (!hdrToken) return false;
  return constantTimeEqual(hdrToken, session.csrfToken);
}

export function hasIngestAdminAuth(c: Context<{ Bindings: Env }>, session: SessionData | null): boolean {
  const authHdr = c.req.header('authorization') ?? '';
  if (c.env.INGEST_API_KEY && authHdr.startsWith('Bearer ')) {
    const token = authHdr.slice(7).trim();
    if (token.length > 0 && constantTimeEqual(token, c.env.INGEST_API_KEY)) {
      return true;
    }
  }
  return session?.role === 'admin';
}

export interface ApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  key_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked: number;
}

export async function createApiKey(
  env: Env,
  userId: string,
  sessionId: string,
  name: string
): Promise<{ id: string; rawKey: string; keyPrefix: string } | null> {
  const id = `key_${randomToken(10)}`;
  const rawKey = `airxiv_${randomToken(24)}`;
  const keyPrefix = rawKey.slice(0, 15);
  const keyHash = await sha256String(rawKey);
  const cleanName = name.trim().slice(0, 80) || 'Agent API Key';

  // Atomically verify session validity, recovery_version, AND active key count < 20 inside ONE statement!
  const inserted = await env.DB.prepare(
    `INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, recovery_version, revoked)
     SELECT ?, u.id, ?, ?, ?, u.recovery_version, 0
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.user_id = ? AND s.credential_version = u.credential_version AND s.expires_at_ms > ?
       AND (SELECT COUNT(*) FROM api_keys WHERE user_id = u.id AND revoked = 0 AND recovery_version = u.recovery_version) < 20
     RETURNING id`
  )
    .bind(id, cleanName, keyPrefix, keyHash, sessionId, userId, Date.now())
    .first<{ id: string }>();

  if (!inserted) return null;
  return { id, rawKey, keyPrefix };
}

export async function revokeApiKey(env: Env, userId: string, keyId: string): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE api_keys SET revoked = 1 WHERE id = ? AND user_id = ? AND revoked = 0`
  )
    .bind(keyId, userId)
    .run();
  return Boolean(res.meta && res.meta.changes > 0);
}

export async function listUserApiKeys(env: Env, userId: string): Promise<ApiKeyRow[]> {
  const rows = await env.DB.prepare(
    `SELECT ak.id, ak.user_id, ak.name, ak.key_prefix, ak.created_at, ak.last_used_at, ak.revoked
     FROM api_keys ak
     JOIN users u ON u.id = ak.user_id
     WHERE ak.user_id = ? AND ak.revoked = 0 AND ak.recovery_version = u.recovery_version
     ORDER BY ak.created_at DESC LIMIT 50`
  )
    .bind(userId)
    .all<ApiKeyRow>();
  return rows.results ?? [];
}

/**
 * Authenticates an API caller via EITHER:
 * 1. Personal Bearer API key (`Authorization: Bearer airxiv_...`) — CSRF-exempt for programmatic AI agents!
 * 2. Browser session cookie (`airxiv_session`) — strictly requires `verifyApiCsrf` on writes!
 */
export async function authenticateApiCaller(
  c: Context<{ Bindings: Env }>
): Promise<{ session: SessionData; viaApiKey: boolean } | null> {
  const authHdr = c.req.header('authorization') ?? '';
  if (authHdr.startsWith('Bearer airxiv_')) {
    const rawKey = authHdr.slice(7).trim();
    if (rawKey.length < 32 || rawKey.length > 128) return null;
    const keyHash = await sha256String(rawKey);
    const row = await c.env.DB.prepare(
      `SELECT ak.id AS key_id, u.id AS user_id, u.username, u.email, u.role,
              u.first_name, u.last_name, u.email_verified
       FROM api_keys ak
       JOIN users u ON u.id = ak.user_id
       WHERE ak.key_hash = ? AND ak.revoked = 0 AND ak.recovery_version = u.recovery_version`
    )
      .bind(keyHash)
      .first<{
        key_id: string;
        user_id: string;
        username: string;
        email: string;
        role: string;
        first_name: string;
        last_name: string;
        email_verified: number;
      }>();

    if (!row) return null;

    // Best-effort last_used_at touch (non-blocking)
    const touch = c.env.DB.prepare(`UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?`)
      .bind(row.key_id)
      .run()
      .catch(() => {});
    try {
      c.executionCtx.waitUntil(touch);
    } catch {
      // ignore in non-worker tests
    }

    return {
      viaApiKey: true,
      session: {
        sessionId: `apikey:${row.key_id}`,
        userId: row.user_id,
        username: row.username,
        email: row.email,
        role: row.role || 'user',
        firstName: row.first_name,
        lastName: row.last_name,
        emailVerified: row.email_verified === 1,
        csrfToken: '',
        expiresAtMs: Date.now() + 60_000,
      },
    };
  }

  const session = await getSession(c);
  if (!session) return null;
  return { session, viaApiKey: false };
}
