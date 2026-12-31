import { Hono, type Context } from 'hono';
import { zValidator } from '../validation/validator';
import { authMiddleware } from '../middleware/auth';
import { dbMiddleware } from '../middleware/db';
import { ensureUserProvisioned } from '../middleware/user';
import { isEmailVerified, requireVerifiedEmail } from '../middleware/verified-email';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { checkOtp, issueAndSendOtp } from '../auth/otp-core';
import { releaseOtp } from '../db/queries/otp';
import { passwordProblem } from '../auth/password-policy';
import {
  KeycloakAdminError,
  changeKeycloakPasswordById,
  recoveryClientConfig,
  type PasswordChangeOutcome,
} from '../auth/keycloak-admin';
import { maskEmail } from '../auth/mask-email';
import { notifyPasswordChanged } from '../auth/security-notice';
import { PasswordChangeConfirmSchema } from '../validation/schemas';
import { requestEmailLang } from '../email/layout';
import { log } from '../observability/logger';
import { recordEvent } from '../observability/app-events';
import type { ApiResponse, ContextVariables, Env } from '../types';
import { problem } from '../http/problem';
import { isSafeAddress } from '../email/smtp';

/**
 * PWD-OTP-01: a signed-in user changes their password only after proving they can read the
 * account's mailbox. Design and the residual `kc_action=UPDATE_PASSWORD` bypass:
 * docs/design/PASSWORD-CHANGE-OTP.md.
 *
 *   POST /api/auth/password-change/request   (no body)
 *   POST /api/auth/password-change/confirm   { code, new_password }
 *
 * Authenticated, so unlike recovery nothing here has to hide whether an account exists; the
 * account is the token's. The password is set here and only here after the code checks out,
 * so a client that skips the UI gets the same protection.
 *
 * Audit trail (structured, never a value: no e-mail, code, password or token):
 *   password_change.requested / .completed / .rejected{reason} / .failed{kind}
 *   password_change.notice_sent / .notice_failed   (the "your password was changed" mail, auth/security-notice.ts)
 */
const passwordChange = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Everything here concerns a credential: never cache (also the 401s and 429s).
passwordChange.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});
// Per-IP limits run before the token is verified, so a flood is refused without JWT/DB work;
// per-user limits are on the routes (they need the authenticated subject).
passwordChange.use('/request', rateLimit(POLICIES.passwordChangeRequestPerIp));
passwordChange.use('/confirm', rateLimit(POLICIES.passwordChangeConfirmPerIp));
passwordChange.use('*', authMiddleware, dbMiddleware, ensureUserProvisioned, requireVerifiedEmail);

const tryAgainLater = (c: Context) => {
  return problem(c, 503, 'service_unavailable', { error: 'try_again_later' });
};

passwordChange.post('/request', rateLimit(POLICIES.passwordChangeRequestPerUser), async (c) => {
  const { email, email_verified: tokenVerified } = c.get('user');
  // An address the mailer refuses (sendOtpEmail: no TLD, non-ASCII, display name) is as good as none: answer 422
  // here instead of a 500 from the send, after a code was already stored.
  if (!email || !isSafeAddress(email)) {
    return problem(c, 422, 'no_email');
  }
  // Only a proven address may receive our mail (the same rule as the login code).
  if (!isEmailVerified(tokenVerified, c.get('emailVerifiedAt'))) {
    return problem(c, 422, 'email_not_verified');
  }
  // No way to set the password afterwards = no point mailing a code.
  if (!recoveryClientConfig(c.env)) {
    log.error('password_change.not_configured', { request_id: c.get('requestId') });
    return tryAgainLater(c);
  }

  const sentTo = maskEmail(email);
  const issued = await issueAndSendOtp(c.get('db'), c.env, {
    userId: c.get('dbUserId'),
    email,
    purpose: 'password_change',
    requestId: c.get('requestId'),
    lang: requestEmailLang(c),
  });
  if (issued.status !== 'sent') {
    return problem(c, 429, issued.status, { retryAfter: issued.retryAfter, extensions: { sent_to: sentTo } });
  }

  log.info('password_change.requested', { request_id: c.get('requestId'), user_id: c.get('dbUserId') });
  const body: ApiResponse<{ sent_to: string }> = { success: true, data: { sent_to: sentTo } };
  return c.json(body, 201);
});

passwordChange.post(
  '/confirm',
  rateLimit(POLICIES.passwordChangeConfirmPerUser),
  zValidator('json', PasswordChangeConfirmSchema),
  async (c) => {
    const { code, new_password: password } = c.req.valid('json');
    const { sub, email, sid, email_verified: tokenVerified } = c.get('user');
    const userId = c.get('dbUserId');
    const requestId = c.get('requestId');
    const rejected = (reason: string) => log.warn('password_change.rejected', { request_id: requestId, user_id: userId, reason });

    if (!email || !isEmailVerified(tokenVerified, c.get('emailVerifiedAt'))) {
      rejected('email_not_verified');
      return problem(c, 422, 'email_not_verified');
    }

    // 1. Policy first: it needs no state, so a typo burns neither a guess nor the code.
    const weakness = passwordProblem(password, email);
    if (weakness) {
      rejected('weak_password');
      return problem(c, 422, 'weak_password', { extensions: { reason: weakness } });
    }

    if (!recoveryClientConfig(c.env)) {
      log.error('password_change.not_configured', { request_id: requestId });
      return tryAgainLater(c);
    }

    // 2. The code: atomic attempt cap, single use, constant-time compare.
    const db = c.get('db');
    const check = await checkOtp(db, c.env, userId, 'password_change', code);
    if (check.status !== 'ok') {
      if (check.status === 'invalid' || check.status === 'max_attempts') recordEvent(c, 'otp_failed', { sub });
      rejected(check.status === 'invalid' ? 'invalid_code' : check.status === 'not_found' ? 'otp_not_found' : 'max_attempts');
      const error = check.status === 'not_found' ? 'otp_not_found' : check.status === 'max_attempts' ? 'max_attempts' : 'invalid_code';
      return problem(c, check.status === 'max_attempts' ? 429 : 400, error);
    }

    // 3. This request owns the code (of N parallel confirms exactly one gets here): set it.
    let outcome: PasswordChangeOutcome;
    try {
      outcome = await changeKeycloakPasswordById(c.env, sub, password, { keepSessionId: sid });
    } catch (err) {
      if (!(err instanceof KeycloakAdminError)) {
        await releaseOtp(db, check.otpId).catch(() => {});
        throw err;
      }
      log.warn('password_change.failed', { request_id: requestId, user_id: userId, kind: err.kind });
      if (err.kind === 'user_not_found' || err.kind === 'ambiguous') {
        // The token's account has no usable Keycloak user: retrying cannot help.
        return problem(c, 422, 'password_change_unavailable');
      }
      // The failure was not the user's: give the code back so they can retry.
      await releaseOtp(db, check.otpId).catch(() => {});
      if (err.kind === 'rejected') {
        return problem(c, 422, 'weak_password', { extensions: { reason: 'rejected' } });
      }
      return tryAgainLater(c);
    }

    log.info('password_change.completed', {
      request_id: requestId,
      user_id: userId,
      other_sessions_ended: outcome.otherSessionsEnded,
    });
    // PWD-NOTIFY-01: tell the owner, after the fact and without ever failing or delaying this answer.
    notifyPasswordChanged(c, { kind: 'change', userId, email, sessions: outcome });

    const body: ApiResponse<never> = { success: true };
    return c.json(body, 200);
  },
);

export default passwordChange;
