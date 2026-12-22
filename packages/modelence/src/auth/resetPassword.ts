import { z } from 'zod';
import bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';

import { Args, Context } from '@/methods/types';
import { ObjectId, RouteParams, RouteResponse } from '@/server';
import { usersCollection, resetPasswordTokensCollection, magicLinkTokensCollection } from './db';
import { getEmailConfig } from '@/app/emailConfig';
import { getAuthConfig } from '@/app/authConfig';
import { time } from '@/time';
import { logError } from '@/telemetry';
import { htmlToText } from '@/utils';
import { validateEmail, validatePassword } from './validators';
import { consumeRateLimit } from '@/server';
import { getConfig } from '@/config/server';
import { invalidateAllUserSessions } from './session';
import { claimUnverifiedEmail } from './claimEmail';
import { hashToken } from './tokenHash';
import { requireSiteUrl } from './siteUrl';
import { setQueryParams, resolveUrl } from './utils';

// Short-lived httpOnly cookie carrying the reset token from the landing route to
// the `resetPassword` mutation, so it never appears on a client-rendered URL.
const RESET_PASSWORD_COOKIE = 'resetPasswordToken';

// Scope the cookie to the API surface so it's only sent on the resetPassword request.
const RESET_PASSWORD_COOKIE_PATH = '/api/_internal/';

// Attributes shared by the set and clear calls. Browsers only remove a cookie
// when the clearing Set-Cookie matches the same path/secure/sameSite/httpOnly,
// so both sites must use these identical flags or the httpOnly cookie can linger.
const RESET_PASSWORD_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  // `lax` so the cookie survives the email-link navigation; `strict` can drop
  // it when the SPA is reached cross-site (some webviews).
  sameSite: 'lax',
  path: RESET_PASSWORD_COOKIE_PATH,
} as const;

/**
 * Looks up a reset token without consuming it. Only matches the hashed form:
 * tokens are stored as `hashToken(rawToken)`, and the caller must present the
 * raw token. There is deliberately no plaintext fallback — matching the raw
 * value against the stored column would let a leaked SHA-256 digest be replayed
 * as a bearer token (submit the digest, it equals the stored value), defeating
 * the point of hashing at rest. Tokens expire within 1 hour (TTL index), so no
 * migration fallback is needed for tokens issued before hashing was deployed.
 */
async function findResetTokenDoc(rawToken: string) {
  return resetPasswordTokensCollection.findOne({ token: hashToken(rawToken) });
}

/**
 * Atomically claims a reset token by `_id` — the single-use enforcement point.
 * Of concurrent requests holding the same token, exactly one gets the doc back;
 * the rest get null. Returns the deleted doc, or null if already claimed.
 */
async function claimResetTokenById(id: ObjectId) {
  return resetPasswordTokensCollection.findOneAndDelete({ _id: id });
}

function defaultPasswordResetTemplate({ email, resetUrl }: { email: string; resetUrl: string }) {
  return `
    <p>Hi,</p>
    <p>We received a request to reset your password for ${email}.</p>
    <p>Click the link below to reset your password:</p>
    <p><a href="${resetUrl}">${resetUrl}</a></p>
    <p>This link will expire in 1 hour.</p>
    <p>If you did not request this password reset, please ignore this email.</p>
  `;
}

const passwordResetSent = {
  success: true,
  message: 'If an account with that email exists, a password reset link has been sent',
};

export async function handleSendResetPasswordToken(args: Args, { connectionInfo }: Context) {
  const email = validateEmail(args.email as string);
  const ip = connectionInfo?.ip;

  if (ip) {
    await consumeRateLimit({
      bucket: 'passwordReset',
      type: 'ip',
      value: ip,
    });
  }

  await consumeRateLimit({
    bucket: 'passwordReset',
    type: 'email',
    value: email,
  });

  // Checked before the user lookup, so these errors never depend on whether the
  // email is registered, and before the token is stored, so no orphaned token.
  const emailProvider = getEmailConfig().provider;
  if (!emailProvider) {
    throw new Error('Email provider is not configured');
  }
  const baseUrl = requireSiteUrl('password reset link');

  // Find user by email
  const userDoc = await usersCollection.findOne(
    { 'emails.address': email, status: { $nin: ['deleted', 'disabled'] } },
    { collation: { locale: 'en', strength: 2 } }
  );

  if (!userDoc) {
    // For security, don't reveal if email exists or not
    return passwordResetSent;
  }

  // Intentionally NOT gated on an existing password: this is a set-OR-reset
  // flow. Passwordless accounts (magic link, OAuth-only) are the documented
  // way to *add* a password — `handleResetPassword` sets the hash whether or
  // not one existed. Requiring `authMethods.password` here would silently dead-
  // end those users (generic success, no email) despite the promised flow.
  // Ownership is still proven by receiving the emailed token, and the response
  // stays generic either way, so this doesn't enable account enumeration.

  // Generate reset token
  const resetToken = randomBytes(32).toString('hex');
  const now = Date.now();
  const createdAt = new Date(now);
  const expiresAt = new Date(now + time.hours(1)); // 1 hour expiry

  // Store only the hash, never the raw token (defense against db leaks).
  await resetPasswordTokensCollection.insertOne({
    userId: userDoc._id,
    email,
    token: hashToken(resetToken),
    createdAt,
    expiresAt,
  });

  // Point the email at the server landing route, not the SPA page, so the raw
  // token never reaches a client-rendered URL.
  const resetUrl = `${baseUrl}/api/_internal/auth/reset-password?token=${resetToken}`;

  // Send email
  const template = getEmailConfig()?.passwordReset?.template || defaultPasswordResetTemplate;
  const htmlTemplate = template({ email, resetUrl, name: '' });
  const textContent = htmlToText(htmlTemplate);

  await emailProvider.sendEmail({
    to: email,
    from: getEmailConfig()?.from || 'noreply@modelence.com',
    subject: getEmailConfig()?.passwordReset?.subject || 'Reset your password',
    text: textContent,
    html: htmlTemplate,
  });

  return passwordResetSent;
}

/**
 * Server landing route for password reset. The email links here instead of the
 * SPA page: we validate the token, stash it in a short-lived httpOnly cookie, and
 * 302-redirect to the tokenless SPA page — so the token never reaches client JS.
 */
export async function handleResetPasswordLanding(params: RouteParams): Promise<RouteResponse> {
  // Config ONLY — no fallback to the request's Host header, which is
  // attacker-controlled and must never decide where an auth flow redirects.
  // Fall back to a same-origin relative redirect rather than trusting the request.
  const baseUrl = (getConfig('_system.site.url') as string | undefined) || '';
  const resetPasswordUrl = resolveUrl(baseUrl, getEmailConfig().passwordReset?.redirectUrl) || '/';

  try {
    const token = z.string().parse(params.query.token);

    const resetTokenDoc = await findResetTokenDoc(token);
    if (!resetTokenDoc || resetTokenDoc.expiresAt < new Date()) {
      throw new Error('This password reset link is invalid or has expired.');
    }

    params.res.cookie(RESET_PASSWORD_COOKIE, token, {
      ...RESET_PASSWORD_COOKIE_OPTIONS,
      maxAge: time.hours(1),
    });

    return {
      status: 302,
      // Suppress the Referer so the token-bearing landing URL never leaks.
      headers: { 'Referrer-Policy': 'no-referrer' },
      redirect: resetPasswordUrl,
    };
  } catch (error) {
    // Surface a fixed, friendly message; never forward the raw error (ZodError or
    // DB error) into the redirect URL. Log the real cause server-side instead.
    logError('Error handling password reset landing:', { error });
    const message = 'This password reset link is invalid or has expired.';
    return {
      status: 302,
      headers: { 'Referrer-Policy': 'no-referrer' },
      redirect: setQueryParams(resetPasswordUrl, { status: 'error', message }),
    };
  }
}

export async function handleResetPassword(args: Args, context: Context) {
  // Prefer the token from the httpOnly cookie set by the landing route.
  // `req` is null for in-process invocations (no cookie to read).
  const cookieToken = context.req?.cookies?.[RESET_PASSWORD_COOKIE];

  // DEPRECATED fallback: token from request args, for older clients that submit it
  // directly. Reintroduces the leak risk the cookie exchange closes — rollout only.
  // TODO(reset-token-arg-fallback): remove the `args.token` path.
  if (!cookieToken && args.token) {
    console.warn(
      '[modelence] resetPassword received a token via request args instead of the httpOnly ' +
        'cookie. This path is deprecated and will be removed; ensure password reset emails link ' +
        'to /api/_internal/auth/reset-password so the token is exchanged server-side.'
    );
  }

  const token = z.string().parse(cookieToken ?? args.token);
  const password = validatePassword(args.password as string);

  const clearCookie = () => {
    // `res` is null for in-process invocations (no response to mutate).
    // Clear with the same flags used to set it; browsers ignore a clear whose
    // attributes don't match, which would leave the httpOnly cookie behind.
    context.res?.clearCookie(RESET_PASSWORD_COOKIE, RESET_PASSWORD_COOKIE_OPTIONS);
  };

  // Look up WITHOUT consuming: if validation/hashing fails (or the user is
  // missing), the link stays valid so the user can retry the same link.
  const resetTokenDoc = await findResetTokenDoc(token);
  if (!resetTokenDoc) {
    clearCookie();
    throw new Error('Invalid or expired reset token');
  }

  if (resetTokenDoc.expiresAt < new Date()) {
    // Expired: remove it and reject.
    await claimResetTokenById(resetTokenDoc._id as ObjectId);
    clearCookie();
    throw new Error('Reset token has expired');
  }

  // Find the user
  const userDoc = await usersCollection.findOne({ _id: resetTokenDoc.userId });
  if (!userDoc) {
    throw new Error('User not found');
  }
  if (userDoc.status === 'disabled' || userDoc.status === 'deleted') {
    // Consume the token and clear the cookie so the link cannot be retried if
    // the account is later re-enabled (matching the magic link path).
    await claimResetTokenById(resetTokenDoc._id as ObjectId);
    clearCookie();
    throw new Error('User account is not active');
  }

  // App-level password policy. Runs before the token is claimed below, so a
  // rejected password leaves the link valid and the user can retry with a
  // compliant one — same rationale as the deferred token lookup above.
  //
  // Legacy tokens predate the `email` field (see the guard on the verify write
  // below), so fall back to the user's first stored address. The hook still
  // runs either way: skipping the policy for those tokens would reopen the very
  // bypass it exists to close.
  await getAuthConfig().validatePassword?.({
    password,
    email: resetTokenDoc.email ?? userDoc.emails?.[0]?.address?.toLowerCase() ?? '',
    context: 'reset',
  });

  // Hash the new password
  const hash = await bcrypt.hash(password, 10);

  // Commit point: atomically claim the token. If a concurrent request already
  // consumed it, abort WITHOUT touching the password (single-use, no double-spend).
  const claimedToken = await claimResetTokenById(resetTokenDoc._id as ObjectId);
  if (!claimedToken) {
    clearCookie();
    throw new Error('Invalid or expired reset token');
  }

  // Revoke the user's other outstanding reset links too, right after claiming this
  // one so that a failure in a later step cannot leave them valid. Each request
  // issues a new token without revoking earlier ones, so a link sent before this
  // reset (valid for up to 1 hour) would otherwise let whoever holds it set a new
  // password again — undoing the lockout below.
  await resetPasswordTokensCollection.deleteMany({ userId: userDoc._id });

  // The reset token proves ownership of the email. If this is the first such
  // proof, the claim also drops the password and linked OAuth providers that
  // whoever pre-registered the address may have attached (the same rule as the
  // magic link path). It must run before the new password is set, or it would
  // wipe that too. Legacy tokens predate the `email` field, so there is no
  // address to claim for them.
  if (resetTokenDoc.email) {
    await claimUnverifiedEmail(userDoc._id, resetTokenDoc.email);
  }

  // Update user's password only while the account remains active.
  const updateResult = await usersCollection.updateOne(
    { _id: userDoc._id, status: { $nin: ['deleted', 'disabled'] } },
    { $set: { 'authMethods.password.hash': hash } }
  );
  if (updateResult.matchedCount === 0) {
    clearCookie();
    throw new Error('User not found');
  }

  // Invalidate all existing sessions for this user so that other browsers/devices
  // are forced to re-authenticate with the new password
  await invalidateAllUserSessions(userDoc._id);

  // Revoke every outstanding magic link token and one-time code for this user's
  // email addresses. A reset is meant to lock out anyone who had access; without
  // this, a magic link or code issued before the reset (valid for up to 15
  // minutes) would still log an attacker back in — bypassing the lockout.
  // Magic link tokens are always stored with a `validateEmail`-lowercased email,
  // while a user's stored addresses may keep their original casing (e.g. OAuth-
  // created accounts), so match on the lowercased form to line up with the
  // stored keys — covering every address, not just the one that was reset.
  const userEmails = Array.from(
    new Set(
      (userDoc.emails ?? [])
        .map((e) => e.address?.toLowerCase())
        .filter((address): address is string => Boolean(address))
    )
  );
  if (userEmails.length > 0) {
    await magicLinkTokensCollection.deleteMany({ email: { $in: userEmails } });
  }

  // Token already consumed at the commit point; just drop the cookie.
  clearCookie();

  return { success: true, message: 'Password has been reset successfully' };
}
