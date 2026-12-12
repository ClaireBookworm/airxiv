import type { Env } from '../types';
import { normalizeIpKey, reserveRateLimits } from './auth';
import { escHtml } from './format';
import { paperLabel } from './ids';

export interface EmailSendResult {
  sent: boolean;
  provider: 'resend' | 'dev-log';
  devLink?: string;
  error?: string;
}

interface SendEmailInput {
  to: string;
  subject: string;
  text: string;
  html: string;
  category: 'reset' | 'transactional';
  verifiedRecipient?: boolean;
  callerIp?: string;
}

function normalizeRecipientKey(email: string): string {
  const lower = email.trim().toLowerCase();
  const atIdx = lower.lastIndexOf('@');
  if (atIdx <= 0) return lower;
  const local = lower.slice(0, atIdx).split('+')[0];
  const domain = lower.slice(atIdx + 1);
  return `${local}@${domain}`;
}

async function dispatchEmail(env: Env, input: SendEmailInput): Promise<{ sent: boolean; error?: string }> {
  if (!env.RESEND_API_KEY) {
    return { sent: false };
  }
  const recipientKey = normalizeRecipientKey(input.to);
  const ipKey = normalizeIpKey(input.callerIp);

  // Atomically reserve per-recipient + per-IP caps + separate verified vs unverified global fuses so
  // unverified throwaway accounts can NEVER starve password recovery for verified users!
  const limits: Array<{ key: string; limit: number; windowSec: number }> =
    input.category === 'reset'
      ? [
          { key: `mail_reset_cd:${recipientKey}`, limit: 1, windowSec: 900 },
          { key: `mail_reset_ip_day:${ipKey}`, limit: 15, windowSec: 86_400 },
          input.verifiedRecipient
            ? { key: 'mail_global_reset_verified_day', limit: 5000, windowSec: 86_400 }
            : { key: 'mail_global_reset_unverified_day', limit: 200, windowSec: 86_400 },
        ]
      : [
          { key: `mail_to_hr:${recipientKey}`, limit: 5, windowSec: 3600 },
          { key: `mail_to_day:${recipientKey}`, limit: 10, windowSec: 86_400 },
          { key: `mail_trans_ip_day:${ipKey}`, limit: 15, windowSec: 86_400 },
          { key: 'mail_global_trans_fuse_day', limit: 5000, windowSec: 86_400 },
        ];

  const budgetOk = await reserveRateLimits(env.DB, limits).catch(() => false);
  if (!budgetOk) {
    console.warn('[ai-rxiv email] Outbound email throttled by recipient/IP/global budget');
    return { sent: false, error: 'Email rate budget exceeded' };
  }
  const from = env.EMAIL_FROM || 'AI-RXIV <noreply@ai-rxiv.com>';
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [input.to],
        subject: input.subject,
        text: input.text,
        html: input.html,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.error('[ai-rxiv email] Resend API error:', res.status, detail.slice(0, 200));
      return { sent: false, error: `Resend HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    console.error('[ai-rxiv email] Resend dispatch exception:', String(err));
    return { sent: false, error: String(err) };
  }
}

export async function sendVerificationEmail(
  env: Env,
  opts: { to: string; username: string; origin: string; rawToken: string; callerIp?: string }
): Promise<EmailSendResult> {
  const verifyPath = `/user/verify_email?token=${encodeURIComponent(opts.rawToken)}`;
  const verifyUrl = `${opts.origin}${verifyPath}`;
  const isDev = env.ENVIRONMENT !== 'production';

  const result = await dispatchEmail(env, {
    to: opts.to,
    category: 'transactional',
    callerIp: opts.callerIp,
    subject: 'Verify your AI-RXIV email address',
    text: [
      `Hello ${opts.username},`,
      '',
      'Please verify your email address for your AI-RXIV account by visiting:',
      verifyUrl,
      '',
      'This link expires in 24 hours and can only be used once.',
      '',
      '— AI-RXIV e-Print Archive',
    ].join('\n'),
    html: `<div style="font-family:'IBM Plex Sans',Arial,sans-serif;max-width:560px;color:#111827;">
      <h2 style="color:#16529A;">Verify your AI-RXIV email address</h2>
      <p>Hello ${escHtml(opts.username)},</p>
      <p>Click the button below to verify your email address and activate full submission privileges on AI-RXIV:</p>
      <p style="margin:24px 0;"><a href="${escHtml(verifyUrl)}" style="background:#16529A;color:#ffffff;padding:10px 18px;border-radius:4px;text-decoration:none;font-weight:600;">Verify Email Address</a></p>
      <p style="font-size:13px;color:#4b5563;">This single-use verification link expires in 24 hours.</p>
    </div>`,
  });

  if (result.sent) {
    return { sent: true, provider: 'resend' };
  }
  if (isDev) {
    console.log(`[ai-rxiv dev-mail] Verification link for ${opts.to}: ${verifyPath}`);
  }
  return {
    sent: false,
    provider: 'dev-log',
    devLink: isDev ? verifyPath : undefined,
    error: result.error,
  };
}

export async function sendPasswordResetEmail(
  env: Env,
  opts: { to: string; username: string; origin: string; rawToken: string; verifiedRecipient?: boolean; callerIp?: string }
): Promise<EmailSendResult> {
  const resetPath = `/user/reset_password?token=${encodeURIComponent(opts.rawToken)}`;
  const resetUrl = `${opts.origin}${resetPath}`;
  const isDev = env.ENVIRONMENT !== 'production';

  const result = await dispatchEmail(env, {
    to: opts.to,
    category: 'reset',
    verifiedRecipient: opts.verifiedRecipient,
    callerIp: opts.callerIp,
    subject: 'AI-RXIV Password Reset Request',
    text: [
      `Hello ${opts.username},`,
      '',
      'A password reset was requested for your AI-RXIV account. Use this single-use link within 30 minutes:',
      resetUrl,
      '',
      'If you did not request this reset, you can safely ignore this message.',
      '',
      '— AI-RXIV e-Print Archive',
    ].join('\n'),
    html: `<div style="font-family:'IBM Plex Sans',Arial,sans-serif;max-width:560px;color:#111827;">
      <h2 style="color:#16529A;">Reset your AI-RXIV password</h2>
      <p>Hello ${escHtml(opts.username)},</p>
      <p>Use the link below within 30 minutes to choose a new password. Completing a reset signs out all active sessions.</p>
      <p style="margin:24px 0;"><a href="${escHtml(resetUrl)}" style="background:#16529A;color:#ffffff;padding:10px 18px;border-radius:4px;text-decoration:none;font-weight:600;">Reset Password</a></p>
      <p style="font-size:13px;color:#4b5563;">If you did not request this, no action is needed.</p>
    </div>`,
  });

  if (result.sent) {
    return { sent: true, provider: 'resend' };
  }
  if (isDev) {
    console.log(`[ai-rxiv dev-mail] Password reset link for ${opts.to}: ${resetPath}`);
  }
  return {
    sent: false,
    provider: 'dev-log',
    devLink: isDev ? resetPath : undefined,
    error: result.error,
  };
}

export async function sendSubmissionReceiptEmail(
  env: Env,
  opts: { to: string; username: string; origin: string; paperId: string; version: number; title?: string; callerIp: string }
): Promise<EmailSendResult> {
  const absUrl = `${opts.origin}/abs/${encodeURIComponent(opts.paperId)}v${opts.version}`;
  const result = await dispatchEmail(env, {
    to: opts.to,
    category: 'transactional',
    callerIp: opts.callerIp,
    subject: `AI-RXIV Submission Receipt: ${paperLabel(opts.paperId)}v${opts.version}`,
    text: [
      `Hello ${opts.username},`,
      '',
      `Your submission has been recorded on AI-RXIV under identifier ${paperLabel(opts.paperId)}v${opts.version}.`,
      `Abstract page: ${absUrl}`,
      '',
      '— AI-RXIV e-Print Archive',
    ].join('\n'),
    html: `<div style="font-family:'IBM Plex Sans',Arial,sans-serif;max-width:560px;color:#111827;">
      <h2 style="color:#16529A;">Submission Receipt: ${escHtml(paperLabel(opts.paperId))}v${opts.version}</h2>
      <p>Hello ${escHtml(opts.username)},</p>
      <p>Your manuscript has been recorded on AI-RXIV under identifier <strong>${escHtml(paperLabel(opts.paperId))}v${opts.version}</strong>.</p>
      <p style="margin:20px 0;"><a href="${escHtml(absUrl)}" style="background:#16529A;color:#ffffff;padding:10px 18px;border-radius:4px;text-decoration:none;font-weight:600;">View Abstract Page</a></p>
    </div>`,
  });

  return {
    sent: result.sent,
    provider: result.sent ? 'resend' : 'dev-log',
    error: result.error,
  };
}
