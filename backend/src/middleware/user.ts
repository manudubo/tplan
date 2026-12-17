import type { Context, Next } from 'hono';
import type { Env, ContextVariables, KeycloakJwtPayload } from '../types';
import { upsertUser, EmailConflictError, type User, type UserClaims } from '../db';
import { healOrphanedEmailOwner } from '../account/orphans';
import { problem } from '../http/problem';
import { setRlsContext, systemDbFor } from '../db/rls';

/**
 * Fit a claim into a varchar(255) column. Keycloak builds `name` from first +
 * last name (up to 255 chars each) and does not forbid NUL, while Postgres
 * rejects NUL and over-long values — which failed provisioning on every
 * request, locking the user out.
 */
function toVarchar255(value: string): string {
  return Array.from(value.replace(/\u0000/g, '')).slice(0, 255).join('');
}

/**
 * Map verified Keycloak JWT claims to the fields stored on the app user row.
 */
export function userClaimsFromJwt(jwtUser: KeycloakJwtPayload): UserClaims {
  return {
    keycloak_id: jwtUser.sub,
    email: toVarchar255(jwtUser.email ?? ''),
    // SV-05: never derive the visible name from an e-mail-shaped username (sign-up by e-mail makes it the address)
    // or from the opaque subject; an empty name is not written over a stored one (upsertUser ignores it).
    name: toVarchar255(jwtUser.name ?? (jwtUser.preferred_username?.includes('@') ? '' : jwtUser.preferred_username) ?? ''),
    email_verified: jwtUser.email_verified,
    issued_at: typeof jwtUser.iat === 'number' && Number.isFinite(jwtUser.iat) ? new Date(jwtUser.iat * 1000) : undefined,
  };
}

/**
 * RI-01: true when `iat` (seconds) is earlier than the user's security epoch. The comparison uses the
 * whole second of the epoch (a token minted in the same second as the recovery is not refused: the
 * sign-in that follows a recovery needs the new password, so it cannot predate it), and a token with no
 * usable iat cannot prove it is newer, so it is refused once an epoch exists. No epoch = never revoked.
 */
export function isTokenRevoked(iat: unknown, validAfter: Date | null | undefined): boolean {
  if (!validAfter) return false;
  const epoch = Math.floor(validAfter.getTime() / 1000);
  return typeof iat !== 'number' || !Number.isFinite(iat) || iat < epoch;
}

/**
 * The 401 for a token older than the epoch. Same challenge as any invalid token (RFC 6750 3.1), so the
 * frontend's single revalidation + "session ended" notice (SESSION-MANAGEMENT G5) applies unchanged.
 */
export function tokenRevokedResponse(c: Context<{ Bindings: Env; Variables: ContextVariables }>) {
  c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
  return problem(c, 401, 'token_revoked');
}

/**
 * upsertUser plus the F1 self-heal (ACC-01): when the token's address is still held by the app row of an
 * account that was deleted by hand in Keycloak, and Keycloak confirms that old identity is gone, the old
 * row is erased and the new user is created. Otherwise the conflict stays (a 409 `email_conflict`).
 * Throws KeycloakAdminError('unavailable') when that cannot be decided (the error handler answers 503).
 */
export async function provisionUser(
  c: Context<{ Bindings: Env; Variables: ContextVariables }>,
): Promise<{ user: User; created: boolean }> {
  const db = c.get('db');
  const claims = userClaimsFromJwt(c.get('user'));
  let result: { user: User; created: boolean };
  try {
    result = await upsertUser(db, claims);
  } catch (err) {
    if (!(err instanceof EmailConflictError)) throw err;
    // Healing erases ANOTHER account's row (one Keycloak confirmed is gone): the system handle when RLS is on.
    if ((await healOrphanedEmailOwner(c.env, systemDbFor(c), claims)) !== 'healed') throw err;
    result = await upsertUser(db, claims);
  }
  // RLS (db/rls.ts): from here on the request's statements run as this user. A no-op when the switch is off.
  await setRlsContext(c, 'userId', result.user.id);
  return result;
}

/**
 * The 409 for an account whose deletion was accepted and is not finished: nothing but the deletion itself
 * may use it (it was fenced, and Keycloak is about to lose the user).
 */
export function accountDeletingResponse(c: Context<{ Bindings: Env; Variables: ContextVariables }>) {
  c.header('Cache-Control', 'no-store');
  return problem(c, 409, 'account_deleting');
}

/**
 * Provisions the app user from JWT claims (race-safe on first login) and
 * refreshes email/name when they changed in Keycloak — see upsertUser.
 * Sets c.set('dbUserId', user.id) for use in downstream route handlers.
 *
 * This middleware MUST run after authMiddleware (which sets c.var.user) and
 * dbMiddleware (which sets c.var.db).
 */
export async function ensureUserProvisioned(
  c: Context<{ Bindings: Env; Variables: ContextVariables }>,
  next: Next,
) {
  // Failures propagate to the global onError handler, which logs them and
  // answers a generic 500 — the raw DB message is never sent to the client.
  const { user } = await provisionUser(c);
  if (isTokenRevoked(c.get('user').iat, user.tokens_valid_after)) return tokenRevokedResponse(c);
  if (user.deletion_state) return accountDeletingResponse(c);
  c.set('dbUserId', user.id);
  c.set('emailVerifiedAt', user.email_verified_at);

  await next();
}
