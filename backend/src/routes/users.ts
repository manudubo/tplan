import { Hono } from 'hono';
import { zValidator } from '../validation/validator';
import {
  getUserByKeycloakId,
  updateUser,
  getTripListByUser,
} from '../db';
import { authMiddleware } from '../middleware/auth';
import { dbMiddleware } from '../middleware/db';
import { systemDbFor } from '../db/rls';
import { accountDeletingResponse, isTokenRevoked, provisionUser, tokenRevokedResponse } from '../middleware/user';
import { isEmailVerified, requireVerifiedEmail } from '../middleware/verified-email';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { deleteAccount, deletionAvailable, hasRecentSignIn } from '../account/deletion';
import { hasStepUpAcr, requiredStepUpLevel, STEPUP_ACR_LEVEL, stepUpAcrRequired, stepUpChallenge } from '../account/stepup';
import { buildAccountExport, MAX_EXPORT_BYTES } from '../account/export';
import { expireLoginHintCookies } from '../account/login-hint-cookie';
import { acquireCredentialLease, releaseCredentialLease } from '../db/queries/credential-lease';
import {
  deleteKeycloakCredential,
  KeycloakAdminError,
  listKeycloakCredentials,
  listKeycloakPasskeys,
  listKeycloakWebAuthnIds,
  type KeycloakPasskey,
  PASSKEY_CREDENTIAL_TYPE,
  recoveryClientConfig,
} from '../auth/keycloak-admin';
import { notifyPasskeyRemoved } from '../auth/security-notice';
import { log } from '../observability/logger';
import type { Env, ContextVariables, ApiResponse } from '../types';
import { AccountDeleteSchema, UpdateUserSchema } from '../validation/schemas';
import { problem } from '../http/problem';
import { apiStatusV2 } from '../http/status-v2';

/**
 * The security epoch (RI-01), the deletion marker (ACC-01) and the claims order marker (F5) are server state: the client
 * gets the profile only.
 */
function publicUser<
  T extends { tokens_valid_after?: unknown; claims_issued_at?: unknown; deletion_state?: unknown; deletion_requested_at?: unknown; deletion_attempts?: unknown },
>(
  user: T,
): Omit<T, 'tokens_valid_after' | 'claims_issued_at' | 'deletion_state' | 'deletion_requested_at' | 'deletion_attempts'> {
  const { tokens_valid_after: _epoch, claims_issued_at: _issued, deletion_state: _state, deletion_requested_at: _at, deletion_attempts: _tries, ...rest } = user;
  return rest;
}

const usersRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Every /users route is authenticated and DB-backed (M-01: GET /me used to
// call getDb(undefined) with no configuration guard).
usersRoute.use('*', authMiddleware, dbMiddleware);
// GET/PATCH /me stay open to unverified accounts (the SPA needs them to learn
// `email_verified` and to finish sign-up); everything else here is gated.
usersRoute.use('/me/trips', requireVerifiedEmail);
// Removing a passkey is a security action on a verified address (an unverified, possibly squatted, account has recovery).
// Only the removal: `/me/passkeys/*` would also match the list, GET /me/passkeys, which stays open like the Account REST
// read it replaces (IDP-03 v2), and GET /me/passkeys/ids (roadmap 02), which is only the list's ids.
usersRoute.on('DELETE', '/me/passkeys/:credentialId', requireVerifiedEmail);

/**
 * An account is "new" for its first week. The app user row is provisioned on
 * the first authenticated request after sign-up, so created_at is the
 * sign-up time to within one session.
 */
export const NEW_ACCOUNT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function isNewAccount(createdAt: Date | string, now: number = Date.now()): boolean {
  const created = new Date(createdAt).getTime();
  return Number.isFinite(created) && now - created < NEW_ACCOUNT_WINDOW_MS;
}

// ===========================================================================
// ROUTES
// ===========================================================================

/**
 * GET /api/users/me
 * Returns the authenticated user's profile.
 * If the user does not exist in the DB yet (first login) it is auto-created;
 * otherwise email/name are refreshed from the token when they changed.
 */
usersRoute.get('/me', async (c) => {
  // Race-safe auto-provision + Keycloak email/name refresh (BUG-03/BUG-08).
  const { user, created } = await provisionUser(c);
  if (isTokenRevoked(c.get('user').iat, user.tokens_valid_after)) return tokenRevokedResponse(c);
  if (user.deletion_state) return accountDeletingResponse(c);

  // Derived (no column, no write): lets the frontend offer the richer
  // new-user onboarding instead of the existing-user passkey nudge.
  const onboarding = { is_new: created || isNewAccount(user.created_at) };
  const email_verified = isEmailVerified(c.get('user').email_verified, user.email_verified_at);
  const response: ApiResponse = { success: true, data: { ...publicUser(user), email_verified, onboarding } };
  // BE-08 point 4: a GET reads, so with API_STATUS_V2 it is always 200 (that the row was just made is
  // `onboarding.is_new`). Off, the first call stays 201, as before.
  if (created && !apiStatusV2(c.env)) {
    c.header('Location', '/api/users/me'); // point 5: every 201 names what it created
    return c.json(response, 201);
  }
  return c.json(response, 200);
});

/**
 * PATCH /api/users/me
 * Updates mutable fields (name, avatar_url, preferences) on the authenticated
 * user's profile.
 */
usersRoute.patch(
  '/me',
  zValidator('json', UpdateUserSchema),
  async (c) => {
    const db = c.get('db');
    const jwtUser = c.get('user');
    const body = c.req.valid('json');

    // Ensure the user exists before updating.
    const existing = await getUserByKeycloakId(db, jwtUser.sub);
    if (!existing) {
      return problem(c, 404, 'not_found', { error: 'User not found' });
    }
    if (isTokenRevoked(jwtUser.iat, existing.tokens_valid_after)) return tokenRevokedResponse(c);
    if (existing.deletion_state) return accountDeletingResponse(c);

    const updated = await updateUser(db, jwtUser.sub, body);
    const email_verified = isEmailVerified(jwtUser.email_verified, updated.email_verified_at);
    const response: ApiResponse = { success: true, data: { ...publicUser(updated), email_verified } };
    return c.json(response);
  },
);

/**
 * GET /api/users/me/trips
 * Shortcut — returns the same trip list as GET /api/trips.
 */
usersRoute.get('/me/trips', async (c) => {
  const db = c.get('db');
  // Auto-provision if needed (idempotent, race-safe on every call).
  const { user } = await provisionUser(c);
  if (isTokenRevoked(c.get('user').iat, user.tokens_valid_after)) return tokenRevokedResponse(c);
  if (user.deletion_state) return accountDeletingResponse(c);

  const userTrips = await getTripListByUser(db, user.id);
  const response: ApiResponse = { success: true, data: userTrips };
  return c.json(response);
});

/**
 * GET /api/users/me/export  (ACC-01)
 * The caller's own data as one JSON file (docs/design/ACCOUNT-DELETION.md section 8). Needs a normal
 * session, not a fresh sign-in: it only hands the person what they already see. Never cached, never
 * mailed, and bounded (rate limited, MAX_EXPORT_BYTES = 32 MiB).
 */
usersRoute.get('/me/export', rateLimit(POLICIES.accountExportPerIp, POLICIES.accountExportPerUser), async (c) => {
  const db = c.get('db');
  c.header('Cache-Control', 'no-store');
  const { user } = await provisionUser(c);
  if (isTokenRevoked(c.get('user').iat, user.tokens_valid_after)) return tokenRevokedResponse(c);
  if (user.deletion_state) return accountDeletingResponse(c);

  const now = new Date();
  const body = JSON.stringify(await buildAccountExport(db, user, now), null, 2);
  if (new TextEncoder().encode(body).length > MAX_EXPORT_BYTES) {
    log.warn('account_export.too_large', { user_id: user.id });
    return problem(c, 413, 'export_too_large');
  }
  c.header('Content-Type', 'application/json; charset=UTF-8');
  c.header('Content-Disposition', `attachment; filename="travelmap-export-${now.toISOString().slice(0, 10)}.json"`);
  return c.body(body);
});

/**
 * Roadmap 03, decision 1 (account/stepup.ts): the level this account must show to be deleted, from its credentials in
 * Keycloak: 2 with a passkey (webauthn-passwordless, the credential the realm's level-2 step asks for), 1 without one. A
 * second-factor security key (`webauthn`) is not a passkey step in this realm, and a Keycloak user that is gone has none.
 * null when Keycloak cannot be asked: the deletion is refused with 503 before anything is touched (never a guess).
 */
async function deletionStepUpLevel(env: Env, sub: string): Promise<number | null> {
  try {
    const credentials = await listKeycloakCredentials(env, sub, 'passkey_list');
    return requiredStepUpLevel(credentials.some((cred) => cred.type === PASSKEY_CREDENTIAL_TYPE));
  } catch (err) {
    if (err instanceof KeycloakAdminError) return err.kind === 'user_not_found' ? requiredStepUpLevel(false) : null;
    throw err;
  }
}

/**
 * DELETE /api/users/me  (ACC-01)
 * Deletes the caller's account, immediately (docs/design/ACCOUNT-DELETION.md, owner decisions 1 and 6).
 * The target is always the token's own subject: there is no id in the request and no admin variant.
 *
 *   body { confirm }  the account's e-mail, typed (a guard against a mis-click)
 *   403 step_up_required  only with STEPUP_REQUIRE_ACR on: the token's `acr` is below the account's level, 2 (passkey)
 *                         when it holds a passkey, 1 (password) when it holds none (decision 1, account/stepup.ts).
 *                         Extensions `acr_values` and `max_age` say what the sign-in must ask for.
 *   503 try_again_later   also with STEPUP_REQUIRE_ACR on when Keycloak cannot say which credentials the account has
 *   403 reauth_required   the token has no `auth_time` or the last interactive sign-in is older than
 *                         REAUTH_MAX_AGE_S: the page sends the person through prompt=login and retries.
 *                         Not 401 on purpose: the SPA treats every 401 as a dead session (revalidate, then
 *                         "session expired"), and this one is a request for a fresh sign-in on a valid session.
 *   422 confirmation_mismatch
 *   503 try_again_later   this server cannot delete safely (no service account or no ledger): nothing was changed
 *   200 { state: 'deleted' }   everything finished
 *   202 { state: 'deleting' }  accepted and fenced; Keycloak or the ledger was unavailable, the sweeper finishes it
 *
 * A request for an account whose deletion was already accepted continues it without asking again: the
 * proof was given the first time and the fence already refuses every older token.
 */
usersRoute.delete(
  '/me',
  rateLimit(POLICIES.accountDeletePerIp, POLICIES.accountDeletePerUser, POLICIES.accountDeleteGlobal),
  async (c) => {
    c.header('Cache-Control', 'no-store');
    const fail = (status: 403 | 422 | 503, code: string) => problem(c, status, code);
    // Refused before anything is touched: a deployment that cannot finish the job must not start it.
    if (!deletionAvailable(c.env)) {
      log.error('account_deletion.not_configured', { request_id: c.get('requestId') });
      return fail(503, 'try_again_later');
    }

    const token = c.get('user');
    const { user } = await provisionUser(c);
    if (isTokenRevoked(token.iat, user.tokens_valid_after)) return tokenRevokedResponse(c);

    if (!user.deletion_state) {
      // Step-up first: one sign-in with acr_values also renews auth_time, so the page needs one round trip, not two.
      if (stepUpAcrRequired(c.env)) {
        const level = await deletionStepUpLevel(c.env, token.sub);
        if (level === null) {
          log.warn('account_deletion.step_up_unavailable', { request_id: c.get('requestId') });
          return fail(503, 'try_again_later');
        }
        if (!hasStepUpAcr(token.acr, level)) {
          log.warn('account_deletion.step_up_required', { request_id: c.get('requestId'), has_acr: token.acr !== undefined, level });
          return problem(c, 403, 'step_up_required', { extensions: stepUpChallenge(level) });
        }
      }
      const authTime = token.auth_time;
      if (!hasRecentSignIn(authTime)) {
        log.warn('account_deletion.reauth_required', { request_id: c.get('requestId'), has_auth_time: typeof authTime === 'number' });
        return fail(403, 'reauth_required');
      }
      const parsed = AccountDeleteSchema.safeParse(await c.req.json().catch(() => ({})));
      const typed = parsed.success ? (parsed.data.confirm ?? '').trim().toLowerCase() : '';
      const expected = user.email.trim() === '' ? 'delete' : user.email.trim().toLowerCase();
      if (typed === '' || typed !== expected) return fail(422, 'confirmation_mismatch');
    }

    log.info('account_deletion.requested', { request_id: c.get('requestId'), user_id: user.id, resumed: user.deletion_state !== null });
    // Deletion erases rows of other people that name this person (blocks against them, invitations to their address):
    // with the RLS switch on it runs on the system handle, like the sweeper that finishes it (db/rls.ts).
    const state = await deleteAccount(c.env, systemDbFor(c), user.id);
    // PRD-02: the sign-in page must not show the deleted address (Keycloak's login-hint cookie) to the next person.
    for (const cookie of expireLoginHintCookies(c.env)) c.header('Set-Cookie', cookie, { append: true });
    const response: ApiResponse<{ state: 'deleted' | 'deleting' }> = { success: true, data: { state } };
    return c.json(response, state === 'deleted' ? 200 : 202);
  },
);

/**
 * IDP-03 v2: is GET /me/passkeys served? "true" or "1" in PASSKEYS_FROM_BACKEND; anything else (the default) is off.
 */
export function passkeysFromBackend(env: { PASSKEYS_FROM_BACKEND?: string | undefined } | undefined): boolean {
  const v = env?.PASSKEYS_FROM_BACKEND?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

/**
 * GET /api/users/me/passkeys  (IDP-03 v2, docs/security/api-audience-and-scopes.md)
 *
 * The caller's passkeys, read by the service account from Keycloak's admin API, so the SPA can list them without
 * manage-account in its own token. Only id, type, label and registration time (ms) leave the server; never the public
 * key, the credential data or anything of another credential type.
 *
 *   404 not_found         PASSKEYS_FROM_BACKEND is off (the same 404 as an unknown route): the SPA reads the Account
 *                         REST API as before. Turn it on before the v2 account roles of the SPA token.
 *   503 try_again_later   this server cannot reach Keycloak (not configured, down): the SPA shows its list error
 *   200 [{ id, type, userLabel, createdDate }]
 *
 * Open to accounts whose address is not verified yet, like the profile page that shows the list.
 */
usersRoute.get('/me/passkeys', rateLimit(POLICIES.passkeyListPerIp, POLICIES.passkeyListPerUser), async (c) => {
  if (!passkeysFromBackend(c.env)) return problem(c, 404, 'not_found', { error: 'Not found' });
  c.header('Cache-Control', 'no-store');
  if (!recoveryClientConfig(c.env)) {
    log.error('passkey_list.not_configured', { request_id: c.get('requestId') });
    return problem(c, 503, 'try_again_later');
  }
  const token = c.get('user');
  const { user } = await provisionUser(c);
  if (isTokenRevoked(token.iat, user.tokens_valid_after)) return tokenRevokedResponse(c);
  if (user.deletion_state) return accountDeletingResponse(c);
  try {
    const passkeys = await listKeycloakPasskeys(c.env, token.sub);
    const response: ApiResponse<KeycloakPasskey[]> = { success: true, data: passkeys };
    return c.json(response);
  } catch (err) {
    if (err instanceof KeycloakAdminError) {
      log.warn('passkey_list.failed', { request_id: c.get('requestId'), kind: err.kind });
      return problem(c, 503, 'try_again_later');
    }
    throw err;
  }
});

/**
 * GET /api/users/me/passkeys/ids  (roadmap 02, docs/design/PASSKEY-SIGNAL.md section B option (b))
 *
 * What the profile page passes to `PublicKeyCredential.signalAllAcceptedCredentials`: the WebAuthn user handle Keycloak
 * registers for this account (base64url of the UTF-8 `sub`) and the WebAuthn ids of every WebAuthn credential the
 * account holds, read by the service account like the list above. Served only with PASSKEYS_FROM_BACKEND, like the list:
 * the Account REST API does not give these ids in a form this code trusts.
 *
 *   404 not_found         PASSKEYS_FROM_BACKEND is off: the page sends no list at all
 *   503 try_again_later   Keycloak cannot be reached: the page sends nothing
 *   200 { userId, credentialIds, complete }
 *                         `complete` false: at least one credential had no id this server could read. The page then sends
 *                         nothing, because a list with a hole makes the device hide a valid passkey.
 *
 * The ids are not secret (every sign-in sends one) but they are the account's: no-store, never logged.
 */
usersRoute.get('/me/passkeys/ids', rateLimit(POLICIES.passkeyListPerIp, POLICIES.passkeyListPerUser), async (c) => {
  if (!passkeysFromBackend(c.env)) return problem(c, 404, 'not_found', { error: 'Not found' });
  c.header('Cache-Control', 'no-store');
  if (!recoveryClientConfig(c.env)) {
    log.error('passkey_ids.not_configured', { request_id: c.get('requestId') });
    return problem(c, 503, 'try_again_later');
  }
  const token = c.get('user');
  const { user } = await provisionUser(c);
  if (isTokenRevoked(token.iat, user.tokens_valid_after)) return tokenRevokedResponse(c);
  if (user.deletion_state) return accountDeletingResponse(c);
  try {
    const { credentialIds, complete } = await listKeycloakWebAuthnIds(c.env, token.sub);
    const userId = Buffer.from(token.sub, 'utf8').toString('base64url');
    const response: ApiResponse<{ userId: string; credentialIds: string[]; complete: boolean }> = {
      success: true,
      data: { userId, credentialIds, complete },
    };
    return c.json(response);
  } catch (err) {
    if (err instanceof KeycloakAdminError) {
      log.warn('passkey_ids.failed', { request_id: c.get('requestId'), kind: err.kind });
      return problem(c, 503, 'try_again_later');
    }
    throw err;
  }
});

const CREDENTIAL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * DELETE /api/users/me/passkeys/:credentialId  (ID-D05, docs/design/PASSKEY-LAST-DELETE.md)
 * Removes one passkey of the caller through the Keycloak admin API, so "never the last one" is a rule of the
 * server and not of the page. The target user is always the token's subject.
 *
 *   403 step_up_required  only with STEPUP_REQUIRE_ACR on: no passkey step (acr 2) in the token (roadmap 03)
 *   403 reauth_required   no sign-in within REAUTH_MAX_AGE_S (same code and meaning as the account deletion)
 *   404 passkey_not_found the id is malformed, is not one of this user's credentials or is not a passkey
 *                         (one answer for all three: no oracle on other accounts' ids)
 *   409 last_passkey      it is the only passkey and the account has no password: nothing is deleted. An account
 *                         that also has a password may delete its last passkey (it can still sign in)
 *   409 passkey_busy      another credential change of this user is running; retry
 *   503 try_again_later   this server cannot reach Keycloak (not configured, down): nothing was deleted
 *   200 { remaining, credentialId? }  the number of passkeys left, and the WebAuthn id of the removed passkey
 *                         (base64url) when Keycloak's data holds one: the page passes it to
 *                         `PublicKeyCredential.signalUnknownCredential` (roadmap 02) so the device can drop its copy
 *
 * The list, the rule and the delete run under a per-user lease (migration 0022), so two requests for the last two
 * passkeys cannot both pass the check. Nothing is logged about the credential: no id, no label.
 */
usersRoute.delete(
  '/me/passkeys/:credentialId',
  rateLimit(POLICIES.passkeyDeletePerIp, POLICIES.passkeyDeletePerUser),
  async (c) => {
    c.header('Cache-Control', 'no-store');
    const fail = (status: 403 | 404 | 409 | 503, code: string) => problem(c, status, code);
    if (!recoveryClientConfig(c.env)) {
      log.error('passkey_delete.not_configured', { request_id: c.get('requestId') });
      return fail(503, 'try_again_later');
    }
    const db = c.get('db');
    const token = c.get('user');
    const { user } = await provisionUser(c);
    if (isTokenRevoked(token.iat, user.tokens_valid_after)) return tokenRevokedResponse(c);
    if (user.deletion_state) return accountDeletingResponse(c);

    // Roadmap 03: with the step-up on, removing a passkey needs a passkey step too (the account holds one by definition).
    // Otherwise a stolen password could strip the passkeys and then delete the account as a password-only one.
    if (stepUpAcrRequired(c.env) && !hasStepUpAcr(token.acr, STEPUP_ACR_LEVEL)) {
      log.warn('passkey_delete.step_up_required', { request_id: c.get('requestId'), has_acr: token.acr !== undefined });
      return problem(c, 403, 'step_up_required', { extensions: stepUpChallenge(STEPUP_ACR_LEVEL) });
    }
    if (!hasRecentSignIn(token.auth_time)) {
      log.warn('passkey_delete.reauth_required', { request_id: c.get('requestId'), has_auth_time: typeof token.auth_time === 'number' });
      return fail(403, 'reauth_required');
    }
    const credentialId = c.req.param('credentialId');
    if (!CREDENTIAL_ID_RE.test(credentialId)) return fail(404, 'passkey_not_found');

    let leased = false;
    try {
      leased = await acquireCredentialLease(db, user.id);
    } catch (err) {
      log.error('passkey_delete.lease_failed', { request_id: c.get('requestId'), error: err });
      return fail(503, 'try_again_later');
    }
    if (!leased) return fail(409, 'passkey_busy');
    try {
      const credentials = await listKeycloakCredentials(c.env, token.sub);
      const wanted = credentials.find((cred) => cred.id.toLowerCase() === credentialId.toLowerCase());
      if (!wanted || wanted.type !== PASSKEY_CREDENTIAL_TYPE) return fail(404, 'passkey_not_found');
      const passkeys = credentials.filter((cred) => cred.type === PASSKEY_CREDENTIAL_TYPE).length;
      const hasPassword = credentials.some((cred) => cred.type === 'password');
      if (passkeys <= 1 && !hasPassword) {
        log.info('passkey_delete.refused_last', { request_id: c.get('requestId'), user_id: user.id });
        return fail(409, 'last_passkey');
      }
      await deleteKeycloakCredential(c.env, token.sub, wanted.id);
      log.info('passkey_delete.completed', { request_id: c.get('requestId'), user_id: user.id, had_password: hasPassword });
      // A removal is a security event: the owner is told by e-mail, after the fact, without ever failing this answer.
      notifyPasskeyRemoved(c, { userId: user.id, email: user.email, remaining: passkeys - 1 });
      const data: { remaining: number; credentialId?: string } = { remaining: passkeys - 1 };
      if (wanted.webauthnId) data.credentialId = wanted.webauthnId;
      const response: ApiResponse<{ remaining: number; credentialId?: string }> = { success: true, data };
      return c.json(response);
    } catch (err) {
      if (err instanceof KeycloakAdminError) {
        // user_not_found here is a token for a Keycloak user that is gone: the same "cannot do it now" for the caller.
        log.warn('passkey_delete.failed', { request_id: c.get('requestId'), kind: err.kind });
        return fail(err.kind === 'user_not_found' ? 404 : 503, err.kind === 'user_not_found' ? 'passkey_not_found' : 'try_again_later');
      }
      throw err;
    } finally {
      await releaseCredentialLease(db, user.id).catch((err: unknown) => {
        log.error('passkey_delete.lease_release_failed', { request_id: c.get('requestId'), error: err });
      });
    }
  },
);

export default usersRoute;
