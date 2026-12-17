import { Hono, type Context } from 'hono';
import { zValidator } from '../validation/validator';
import { systemDbMiddleware } from '../middleware/db';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { getUserByEmail, getUserByKeycloakId, markEmailVerified, revokeTokensIssuedBefore } from '../db';
import { users } from '../db/schema';
import { consumePendingRecovery, issuePendingRecovery } from '../auth/pending-recovery';
import { consumeOtpAttempt, getLatestUnexpiredOtp, otpSubjectForUser, releaseOtp } from '../db/queries/otp';
import { checkOtp, isRecoveryLocked, issueAndSendOtp, noteRecoveryFailure, timingSafeCompare } from '../auth/otp-core';
import { otpRequesterKey } from '../auth/otp-requester';
import { requestEmailLang } from '../email/layout';
import { notifyPasswordChanged } from '../auth/security-notice';
import { passwordProblem } from '../auth/password-policy';
import { KeycloakAdminError, recoveryClientConfig, resetKeycloakPassword, findRecoveryIdentity, type RecoveryOutcome } from '../auth/keycloak-admin';
import { RecoveryConfirmSchema, RecoveryRequestSchema } from '../validation/schemas';
import { log } from '../observability/logger';
import { recordEvent } from '../observability/app-events';
import type { ApiResponse, ContextVariables, Env } from '../types';
import { problem } from '../http/problem';

/**
 * Account recovery for passkey-only users on a device without passkey
 * support: an e-mail code proves ownership of the address, then the backend
 * sets a new password in Keycloak through the Admin API.
 *
 *   POST /api/auth/recovery/request  { email }
 *   POST /api/auth/recovery/confirm  { email, code, new_password }
 *
 * Both are unauthenticated, so the design goal is that nothing observable
 * depends on whether an account exists:
 *
 *  - request: the same 202 body for every well-formed address. The lookup is
 *    the only work done before answering; issuing and mailing the code run in
 *    the background (waitUntil on Workers) for an existing account and not at
 *    all otherwise, so latency cannot tell them apart.
 *  - confirm: every failure of the code check (no such account, no pending
 *    code, wrong code, burned code) is the same 400 `invalid_code`, and the
 *    unknown-account path does the same database and HMAC work as a wrong
 *    guess on a real account.
 *  - rate limits are keyed by IP, by the (normalised) address in the body and
 *    by a global bucket, none of which depends on the account.
 * The password policy runs first and needs no account, so a typo does not
 * burn a guess and reveals nothing.
 */
const recovery = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

const GENERIC_REQUEST_MESSAGE = 'If an account exists for that address, a recovery code has been sent.';

// Per-IP first: a flood is refused before the body is parsed or the DB touched.
recovery.use('/request', rateLimit(POLICIES.recoveryRequestPerIp));
recovery.use('/confirm', rateLimit(POLICIES.recoveryConfirmPerIp));
// Recovery runs before any identity exists and reads accounts by email: the system handle (RLS ficha 06).
recovery.use('*', systemDbMiddleware);

/** Sent when recovery is switched off or Keycloak cannot be used right now. */
function tryAgainLater(c: Context) {
  c.header('Cache-Control', 'no-store');
  return problem(c, 503, 'service_unavailable', { error: 'try_again_later' });
}

// ---------------------------------------------------------------------------
// Background work (code issuing + mail)
// ---------------------------------------------------------------------------

const background = new Set<Promise<void>>();

function runInBackground(c: Context, task: () => Promise<void>): void {
  const p: Promise<void> = task()
    .catch((err: unknown) => {
      // Scrubbed by the logger (no address, no code). The caller already got
      // the generic answer, which is the point.
      log.error('recovery.background_failed', { error: err });
    })
    .finally(() => {
      background.delete(p);
    });
  background.add(p);
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    // Not on Workers (Node server, tests): the promise runs on its own.
  }
}

/** Test hook: resolves when every in-flight recovery mail has been handled. */
export async function __settleRecoveryBackgroundForTests(): Promise<void> {
  while (background.size > 0) await Promise.allSettled([...background]);
}

// ---------------------------------------------------------------------------
// POST /api/auth/recovery/request
// ---------------------------------------------------------------------------

recovery.post(
  '/request',
  zValidator('json', RecoveryRequestSchema),
  rateLimit(POLICIES.recoveryRequestPerEmail, POLICIES.recoveryRequestGlobal),
  async (c) => {
    // Configuration, not account state: safe to reveal. No secret = nothing
    // could be recovered with a code, so none is sent.
    if (!recoveryClientConfig(c.env)) {
      log.error('recovery.not_configured', { request_id: c.get('requestId') });
      return tryAgainLater(c);
    }

    const { email } = c.req.valid('json');
    const db = c.get('db');
    const user = await getUserByEmail(db, email);

    if (user?.deletion_state) {
      // ACC-01 / SV-01: an account being deleted is never recoverable. Same 202, nothing mailed.
      log.info('recovery.request_outcome', { request_id: c.get('requestId'), branch: 'app_user', outcome: 'deletion_pending' });
    } else if (user) {
      const lang = requestEmailLang(c); // read before the response is sent
      runInBackground(c, async () => {
        // A pending code or the hourly cap just means "no new mail"; the
        // caller is never told.
        const issued = await issueAndSendOtp(db, c.env, {
          userId: user.id,
          email: user.email,
          purpose: 'recovery',
          requestId: c.get('requestId'),
          lang,
        });
        // Operator diagnosis only (no address, no code): the caller is never told which branch ran.
        log.info('recovery.request_outcome', { request_id: c.get('requestId'), branch: 'app_user', outcome: issued.status });
      });
    } else {
      const lang = requestEmailLang(c);
      runInBackground(c, async () => {
        const identity = await findRecoveryIdentity(c.env, email);
        if (identity) await issuePendingRecovery(db, c.env, identity, lang);
        log.info('recovery.request_outcome', { request_id: c.get('requestId'), branch: 'idp_only', outcome: identity ? 'identity_found' : 'identity_not_found' });
      });
    }

    c.header('Cache-Control', 'no-store');
    return c.json({ success: true as const, message: GENERIC_REQUEST_MESSAGE }, 202);
  },
);

// ---------------------------------------------------------------------------
// POST /api/auth/recovery/confirm
// ---------------------------------------------------------------------------

/** A well-formed hash no code maps to: the unknown-account path compares against it. */
const DECOY_HASH = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

const invalidCode = (c: Context) => {
  c.header('Cache-Control', 'no-store');
  return problem(c, 400, 'invalid_code');
};

/** IDP-01: RECOVERY_PASSKEY_POLICY=password restores the old behaviour; anything else re-enrols a passkey. */
const passkeyPolicy = (env: Env): 'reenrol' | 'password' =>
  env.RECOVERY_PASSKEY_POLICY?.trim().toLowerCase() === 'password' ? 'password' : 'reenrol';

/**
 * The 200 of a successful confirm. A password set gets the PWD-NOTIFY-01 notice; a passkey-only account got
 * Keycloak's re-enrolment e-mail instead (which is itself the notice) and the client is told so, because the
 * password typed on the form was not used.
 */
function recovered(c: Context<{ Bindings: Env; Variables: ContextVariables }>, outcome: RecoveryOutcome, who: { userId: number; email: string }) {
  c.header('Cache-Control', 'no-store');
  if (outcome === 'passkey_email_sent') {
    log.info('recovery.passkey_reenrol_sent', { request_id: c.get('requestId') });
    return c.json({ success: true as const, data: { next: 'passkey_email' as const } }, 200);
  }
  // PWD-NOTIFY-01: tell the owner, in the background, whatever happens next.
  notifyPasswordChanged(c, { kind: 'recovery', userId: who.userId, email: who.email });
  const body: ApiResponse<never> = { success: true };
  return c.json(body, 200);
}

recovery.post(
  '/confirm',
  zValidator('json', RecoveryConfirmSchema),
  rateLimit(POLICIES.recoveryConfirmPerEmail, POLICIES.recoveryConfirmGlobal),
  async (c) => {
    const { email, code, new_password: password } = c.req.valid('json');

    // 1. Password policy: no account, no state, no Keycloak.
    const weakness = passwordProblem(password, email);
    if (weakness) {
      c.header('Cache-Control', 'no-store');
      return problem(c, 422, 'weak_password', { extensions: { reason: weakness } });
    }

    if (!recoveryClientConfig(c.env)) {
      log.error('recovery.not_configured', { request_id: c.get('requestId') });
      return tryAgainLater(c);
    }

    const db = c.get('db');
    const user = await getUserByEmail(db, email);
    // AU-02 without outsider lockout: failed guesses count per account AND requesting network (keyed hash), so
    // someone who only knows the address spends their own allowance, never the owner's.
    const requester = await otpRequesterKey(c, c.env.OTP_SECRET);

    // A challenge issued before the app's first login is bound to Keycloak's subject.
    // Consume it even if a concurrent first login has since created the local row.
    const pendingSubject = await consumePendingRecovery(db, c.env, email, code, requester);
    if (pendingSubject) {
      if (user && (user.keycloak_id !== pendingSubject || user.deletion_state)) return invalidCode(c);
      try {
        const outcome = await resetKeycloakPassword(c.env, email, password, {
          expectedUserId: pendingSubject, purgeOtherCredentials: !user?.email_verified_at, requireCleanup: true,
          passkeyOnly: passkeyPolicy(c.env),
        });
        // A first API request can provision this subject while Keycloak is being updated.
        // Never merge another identity when either unique key conflicts.
        await db.insert(users).values({ keycloak_id: pendingSubject, email, name: '' }).onConflictDoNothing();
        const local = await getUserByKeycloakId(db, pendingSubject);
        if (!local || local.deletion_state || local.email.trim().toLowerCase() !== email) return invalidCode(c);
        await revokeTokensIssuedBefore(db, local.id);
        await markEmailVerified(db, local.id);
        return recovered(c, outcome, { userId: local.id, email: local.email });
      } catch (err) {
        // Never release a consumed challenge across a partial credential mutation.
        // A fresh request is safe and can retry the idempotent completion steps.
        if (!(err instanceof KeycloakAdminError)) throw err;
        if (err.kind === 'user_not_found' || err.kind === 'ambiguous') return invalidCode(c);
        if (err.kind === 'rejected') {
          return problem(c, 422, 'weak_password', { extensions: { reason: 'rejected' } });
        }
        return tryAgainLater(c);
      }
    }

    // 2. Unknown account, or one being deleted (ACC-01): spend what a wrong guess on a real one spends
    //    (pending-code read, attempt update, HMAC compare), answer the same. A deletion in progress is
    //    not resettable, the same rule the pending branch above applies.
    if (!user || user.deletion_state) {
      await getLatestUnexpiredOtp(db, 0, 'recovery');
      // The same reads and writes as the daily cap does for a real account (AU-02), on a subject no account has.
      await isRecoveryLocked(db, otpSubjectForUser(0), requester);
      await consumeOtpAttempt(db, 0);
      await timingSafeCompare(code, DECOY_HASH, c.env.OTP_SECRET);
      await noteRecoveryFailure(db, otpSubjectForUser(0), requester);
      recordEvent(c, 'otp_failed'); // no actor: the caller is unauthenticated and the address is never hashed
      return invalidCode(c);
    }

    // 3. The code: atomic attempt cap, single use, constant-time compare.
    //    Every failure is the same answer (see the header comment).
    const check = await checkOtp(db, c.env, user.id, 'recovery', code, requester);
    if (check.status !== 'ok') {
      if (check.status === 'invalid' || check.status === 'max_attempts') recordEvent(c, 'otp_failed');
      return invalidCode(c);
    }

    // 4. This request now owns the code: set the password. Of N parallel
    //    confirms with the right code exactly one reaches this line.
    let outcome: RecoveryOutcome;
    try {
      outcome = await resetKeycloakPassword(c.env, user.email, password, {
        // SV-01/BE-01: reset only the Keycloak subject this app row belongs to. The stored address can be
        // stale (changed in Keycloak, not yet synced) and now belong to another identity: that is
        // user_not_found (422 recovery_unavailable), never a reset of the other account.
        expectedUserId: user.keycloak_id,
        // Never proved the address (squatting): drop passkeys + sessions too.
        purgeOtherCredentials: user.email_verified_at === null,
        passkeyOnly: passkeyPolicy(c.env),
      });
    } catch (err) {
      if (!(err instanceof KeycloakAdminError)) {
        await releaseOtp(db, check.otpId).catch(() => {});
        throw err;
      }
      c.header('Cache-Control', 'no-store');
      if (err.kind === 'user_not_found' || err.kind === 'ambiguous') {
        // The code is spent: retrying cannot help. Operator-visible in the log.
        log.error('recovery.account_not_resettable', { request_id: c.get('requestId'), kind: err.kind });
        return problem(c, 422, 'recovery_unavailable');
      }
      // The failure was not the user's: give the code back so they can retry.
      await releaseOtp(db, check.otpId).catch(() => {});
      if (err.kind === 'rejected') {
        return problem(c, 422, 'weak_password', { extensions: { reason: 'rejected' } });
      }
      return tryAgainLater(c);
    }

    // RI-01: access tokens issued before this moment die now (the API verifies JWTs offline, and the
    // address is about to count as verified: a session a squatter held must not inherit that). Set
    // before the verification, so a failure in between never leaves old tokens with new rights.
    await revokeTokensIssuedBefore(db, user.id);
    // Controlling the mailbox is the proof the sign-up flow asks for.
    await markEmailVerified(db, user.id);
    return recovered(c, outcome, { userId: user.id, email: user.email });
  },
);

export default recovery;
