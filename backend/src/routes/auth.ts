import { Hono } from 'hono';
import { MALFORMED_CODE, zValidator } from '../validation/validator';
import { authMiddleware } from '../middleware/auth';
import { dbMiddleware } from '../middleware/db';
import { ensureUserProvisioned } from '../middleware/user';
import type { Env, ContextVariables, ApiResponse } from '../types';
import { OtpVerifySchema } from '../validation/schemas';
import { requireVerifiedEmail } from '../middleware/verified-email';
import { isEmailVerified } from '../middleware/verified-email';
import { markEmailVerified } from '../db';
import { checkOtp, issueAndSendOtp } from '../auth/otp-core';
import { requestEmailLang } from '../email/layout';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { recordEvent } from '../observability/app-events';
import { problem } from '../http/problem';
import { isSafeAddress } from '../email/smtp';

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

const authRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Per-IP limits run before the token is verified, so a flood is rejected
// without JWT/DB work; per-user limits run after authentication.
authRoute.use('/otp-request', rateLimit(POLICIES.otpRequestPerIp));
authRoute.use('/otp-verify', rateLimit(POLICIES.otpVerifyPerIp));
authRoute.use('/email-verify/request', rateLimit(POLICIES.emailVerifyRequestPerIp));
authRoute.use('/email-verify/confirm', rateLimit(POLICIES.emailVerifyConfirmPerIp));
authRoute.use('*', authMiddleware, dbMiddleware, ensureUserProvisioned);
// Login OTP needs a verified account like the rest of the API. The
// /email-verify/* endpoints below are the deliberate exception: they are how
// an unverified account becomes verified.
authRoute.use('/otp-request', requireVerifiedEmail);
authRoute.use('/otp-verify', requireVerifiedEmail);

// Unexpected failures propagate to the global errorHandler (M-09), which logs
// them and answers a generic 500.

// POST /api/auth/otp-request
// No request body — email is taken from c.var.user.email
authRoute.post('/otp-request', rateLimit(POLICIES.otpRequestPerUser), async (c) => {
  const { email, email_verified: tokenVerified } = c.get('user');
  // An address the mailer refuses (sendOtpEmail: no TLD, non-ASCII, display name) is as good as none: answer 422
  // here instead of a 500 from the send, after a code was already stored.
  if (!email || !isSafeAddress(email)) {
    return problem(c, 422, 'no_email');
  }
  // The code only ever goes to the account's own address, and only once
  // it is verified (by Keycloak, or by the sign-up OTP): otherwise anyone
  // could register an account with a stranger's address and use our mailbox
  // to spam it. (email-verify/request below is the one sanctioned exception.)
  if (!isEmailVerified(tokenVerified, c.get('emailVerifiedAt'))) {
    return problem(c, 422, 'email_not_verified');
  }

  const issued = await issueAndSendOtp(c.get('db'), c.env, {
    userId: c.get('dbUserId'),
    email,
    purpose: 'login',
    requestId: c.get('requestId'),
    lang: requestEmailLang(c),
  });
  if (issued.status !== 'sent') {
    return problem(c, 429, issued.status, { retryAfter: issued.retryAfter });
  }

  const response: ApiResponse<never> = { success: true };
  return c.json(response, 201);
});

// POST /api/auth/otp-verify
// Body: { code: string } — validated by OtpVerifySchema
authRoute.post('/otp-verify', rateLimit(POLICIES.otpVerifyPerUser), zValidator('json', OtpVerifySchema, MALFORMED_CODE), async (c) => {
  const { code } = c.req.valid('json');

  const check = await checkOtp(c.get('db'), c.env, c.get('dbUserId'), 'login', code);
  if (check.status === 'ok') {
    const response: ApiResponse<never> = { success: true };
    return c.json(response, 200);
  }
  if (check.status === 'invalid' || check.status === 'max_attempts') recordEvent(c, 'otp_failed', { sub: c.get('user').sub });
  const failure = check.status === 'not_found' ? 'otp_not_found' : check.status === 'max_attempts' ? 'max_attempts' : 'invalid_code';
  return problem(c, check.status === 'max_attempts' ? 429 : 400, failure);
});

// ---------------------------------------------------------------------------
// Sign-up e-mail verification
// ---------------------------------------------------------------------------

// POST /api/auth/email-verify/request
// No body - the code goes to the TOKEN's e-mail even though it is not verified
// yet. This is the only place an unverified address receives our mail, so it
// is bounded per IP, per account and per address (POLICIES.emailVerify*) and
// by the same pending-code and hourly cap as every other OTP.
authRoute.post(
  '/email-verify/request',
  rateLimit(POLICIES.emailVerifyRequestPerUser, POLICIES.emailVerifyRequestPerEmail),
  async (c) => {
    const { email, email_verified: tokenVerified } = c.get('user');
    if (!email || !isSafeAddress(email)) {
      return problem(c, 422, 'no_email');
    }
    if (isEmailVerified(tokenVerified, c.get('emailVerifiedAt'))) {
      const response: ApiResponse<{ email_verified: true }> = { success: true, data: { email_verified: true } };
      return c.json(response, 200);
    }

    const issued = await issueAndSendOtp(c.get('db'), c.env, {
      userId: c.get('dbUserId'),
      email,
      purpose: 'email_verify',
      requestId: c.get('requestId'),
      lang: requestEmailLang(c),
    });
    if (issued.status !== 'sent') {
      return problem(c, 429, issued.status, { retryAfter: issued.retryAfter });
    }
    const response: ApiResponse<never> = { success: true };
    return c.json(response, 201);
  },
);

// POST /api/auth/email-verify/confirm
// Body: { code } - atomic attempt counter, single use, constant-time compare.
authRoute.post(
  '/email-verify/confirm',
  rateLimit(POLICIES.emailVerifyConfirmPerUser),
  zValidator('json', OtpVerifySchema, MALFORMED_CODE),
  async (c) => {
    const { code } = c.req.valid('json');
    const db = c.get('db');
    const userId = c.get('dbUserId');

    const check = await checkOtp(db, c.env, userId, 'email_verify', code);
    if (check.status !== 'ok') {
      if (check.status === 'invalid' || check.status === 'max_attempts') recordEvent(c, 'otp_failed', { sub: c.get('user').sub });
      const failure = check.status === 'not_found' ? 'otp_not_found' : check.status === 'max_attempts' ? 'max_attempts' : 'invalid_code';
      return problem(c, check.status === 'max_attempts' ? 429 : 400, failure);
    }

    // Only the confirmation that flips the account counts as a sign-up (not a repeat on a verified one).
    const firstTime = !c.get('emailVerifiedAt');
    await markEmailVerified(db, userId);
    if (firstTime) recordEvent(c, 'signup_verified', { sub: c.get('user').sub });
    const response: ApiResponse<{ email_verified: true }> = { success: true, data: { email_verified: true } };
    return c.json(response, 200);
  },
);

export default authRoute;
