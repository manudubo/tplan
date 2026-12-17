import { log } from '../observability/logger';
import { noteRecoveryClientUse } from '../observability/recovery-usage';
import type { Env } from '../types';

/**
 * Keycloak Admin API client. Its first job: set a user's password, after a
 * mailbox code proved it is the owner asking: account recovery by e-mail address
 * (routes/recovery.ts) and a signed-in user's password change by user id
 * (routes/password-change.ts, changeKeycloakPasswordById). Its second (ACC-01, the last
 * section of this file): end the sessions of, disable and delete the account of the caller
 * (account/deletion.ts), all under the same role.
 *
 * Authentication: client_credentials for a dedicated confidential client
 * (KEYCLOAK_RECOVERY_CLIENT_ID, default `travelmap-recovery`, secret in
 * KEYCLOAK_RECOVERY_CLIENT_SECRET) whose service account has only the
 * realm-management roles view-users + manage-users. A fresh token is fetched
 * per recovery (rare, security-sensitive; nothing is cached or stored).
 *
 * Base URL: KEYCLOAK_ADMIN_URL, else KEYCLOAK_URL. Both may carry the `/auth`
 * path prefix (KC_HTTP_RELATIVE_PATH) and may be an internal address such as
 * http://keycloak:8080/auth; trailing slashes are ignored.
 *
 * Failure model - the route turns each kind into a response that does not
 * reveal Keycloak internals:
 *   unavailable    token/admin call failed: 401/403/5xx, network error,
 *                  timeout, unparseable answer. Retryable; "try again later".
 *   user_not_found no enabled Keycloak user has exactly this e-mail.
 *   ambiguous      more than one does (never guess which to reset).
 *   rejected       Keycloak refused the password (its own realm policy).
 * Nothing here logs the e-mail, the password, the secret or a token; log
 * lines carry the stage and HTTP status only. Every use of the client is also counted and logged
 * as `recovery.client_used`, with a burst alert (observability/recovery-usage.ts, RECOVERY-ALERT-01).
 */
export type KeycloakAdminFailure = 'unavailable' | 'user_not_found' | 'ambiguous' | 'rejected';

export class KeycloakAdminError extends Error {
  readonly kind: KeycloakAdminFailure;
  constructor(kind: KeycloakAdminFailure) {
    super(`Keycloak admin call failed: ${kind}`);
    this.name = 'KeycloakAdminError';
    this.kind = kind;
  }
}

export const DEFAULT_RECOVERY_CLIENT_ID = 'travelmap-recovery';
export const KEYCLOAK_ADMIN_TIMEOUT_MS = 4000;
const MAX_RESPONSE_CHARS = 1_000_000;
/** Keycloak session ids are 24 random URL-safe characters, NOT UUIDs (found against the real server). */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let timeoutMs = KEYCLOAK_ADMIN_TIMEOUT_MS;
/** Test hook (a real timeout test cannot wait 4 s). Never called by production code. */
export function __setKeycloakAdminTimeoutForTests(ms: number | undefined): void {
  timeoutMs = ms ?? KEYCLOAK_ADMIN_TIMEOUT_MS;
}

type AdminEnv = Pick<
  Env,
  'KEYCLOAK_URL' | 'KEYCLOAK_REALM' | 'KEYCLOAK_ADMIN_URL' | 'KEYCLOAK_RECOVERY_CLIENT_ID' | 'KEYCLOAK_RECOVERY_CLIENT_SECRET'
> &
  Partial<Pick<Env, 'RECOVERY_ALERT_THRESHOLD' | 'RECOVERY_ALERT_WINDOW_MIN'>>;

const trimSlashes = (u: string) => u.trim().replace(/\/+$/, '');

export interface RecoveryClientConfig {
  base: string;
  realm: string;
  clientId: string;
  clientSecret: string;
}

/** null = account recovery is not configured (no secret, no base URL or no realm). */
export function recoveryClientConfig(env: AdminEnv): RecoveryClientConfig | null {
  const base = trimSlashes(env.KEYCLOAK_ADMIN_URL?.trim() ? env.KEYCLOAK_ADMIN_URL : (env.KEYCLOAK_URL ?? ''));
  const realm = (env.KEYCLOAK_REALM ?? '').trim();
  const clientSecret = env.KEYCLOAK_RECOVERY_CLIENT_SECRET ?? '';
  if (base === '' || realm === '' || clientSecret.trim() === '') return null;
  const clientId = env.KEYCLOAK_RECOVERY_CLIENT_ID?.trim() || DEFAULT_RECOVERY_CLIENT_ID;
  return { base, realm, clientId, clientSecret };
}

async function send(stage: string, url: string, init: RequestInit): Promise<{ status: number; text: string }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = (await res.text()).slice(0, MAX_RESPONSE_CHARS);
    return { status: res.status, text };
  } catch (err) {
    // Network error, timeout (AbortError/TimeoutError) or refused redirect.
    log.warn('recovery.keycloak_unreachable', { stage, reason: err instanceof Error ? err.name : 'unknown' });
    throw new KeycloakAdminError('unavailable');
  }
}

function parseJson(stage: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    log.warn('recovery.keycloak_bad_body', { stage });
    throw new KeycloakAdminError('unavailable');
  }
}

async function serviceToken(cfg: RecoveryClientConfig): Promise<string> {
  const { status, text } = await send('token', `${cfg.base}/realms/${encodeURIComponent(cfg.realm)}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
    }).toString(),
  });
  if (status !== 200) {
    // 401 = wrong/rotated secret, 5xx = Keycloak down: an operator problem either way.
    log.error('recovery.keycloak_token_failed', { status });
    throw new KeycloakAdminError('unavailable');
  }
  const token = (parseJson('token', text) as { access_token?: unknown } | null)?.access_token;
  if (typeof token !== 'string' || token === '' || token.length > 8192) {
    log.error('recovery.keycloak_token_failed', { status, reason: 'no access_token' });
    throw new KeycloakAdminError('unavailable');
  }
  return token;
}

/**
 * Set `password` (permanent, not temporary) for the Keycloak user whose e-mail
 * is exactly `email` (case-insensitive). Throws KeycloakAdminError.
 */
export const PASSKEY_ENROLMENT_ACTION = 'webauthn-register-passwordless';

export interface ResetOptions {
  /** Bind a recovery challenge to the identity it was issued for. */
  expectedUserId?: string;
  /** Incomplete registration must not report success while enrolment still blocks login. */
  requireCleanup?: boolean;
  /**
   * The account never proved its address (squatting case): also delete every
   * non-password credential (passkeys the squatter may have enrolled), so only
   * the mailbox owner keeps access. Sessions are ended for every account.
   */
  purgeOtherCredentials: boolean;
  /**
   * IDP-01 / M5: what to do with an account whose passkeys survive the recovery and that has no password.
   * 'reenrol' (default): set no password; e-mail a Keycloak action link to register a new passkey instead
   * and end every session, so recovery never turns a passkey-only account into a phishable password one.
   * 'password': the old behaviour (set the password), kept as a switch for the owner (RECOVERY_PASSKEY_POLICY).
   */
  passkeyOnly?: 'reenrol' | 'password';
}

/** What a recovery did in Keycloak: set the password, or sent the passkey re-enrolment e-mail (IDP-01). */
export type RecoveryOutcome = 'password_set' | 'passkey_email_sent';

/** Lifespan of the re-enrolment link, in seconds: the realm default for admin action tokens is 12 h. */
export const PASSKEY_REENROL_LIFESPAN_S = 900;

export async function resetKeycloakPassword(
  env: AdminEnv,
  email: string,
  password: string,
  opts: ResetOptions = { purgeOtherCredentials: false },
): Promise<RecoveryOutcome> {
  const cfg = recoveryClientConfig(env);
  if (!cfg) throw new KeycloakAdminError('unavailable');
  const admin = `${cfg.base}/admin/realms/${encodeURIComponent(cfg.realm)}`;
  noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: cfg.clientId });
  const token = await serviceToken(cfg);
  const auth = { Authorization: `Bearer ${token}`, Accept: 'application/json' };

  const found = await send('find_user', `${admin}/users?${new URLSearchParams({ email, exact: 'true', max: '5' })}`, {
    method: 'GET',
    headers: auth,
  });
  if (found.status !== 200) {
    log.error('recovery.keycloak_admin_failed', { stage: 'find_user', status: found.status });
    throw new KeycloakAdminError('unavailable');
  }
  const list = parseJson('find_user', found.text);
  if (!Array.isArray(list)) throw new KeycloakAdminError('unavailable');
  const wanted = email.trim().toLowerCase();
  const matches = list.filter(
    (u): u is { id: string; email: string; enabled?: boolean; emailVerified?: boolean; requiredActions?: unknown } =>
      typeof u === 'object' && u !== null &&
      typeof (u as { id?: unknown }).id === 'string' && UUID_RE.test((u as { id: string }).id) &&
      typeof (u as { email?: unknown }).email === 'string' &&
      (u as { email: string }).email.trim().toLowerCase() === wanted &&
      (u as { enabled?: unknown }).enabled !== false,
  );
  if (matches.length === 0) throw new KeycloakAdminError('user_not_found');
  if (matches.length > 1) {
    log.error('recovery.keycloak_ambiguous_email', { matches: matches.length });
    throw new KeycloakAdminError('ambiguous');
  }

  if (opts.expectedUserId && matches[0]!.id !== opts.expectedUserId) {
    throw new KeycloakAdminError('user_not_found');
  }

  // IDP-01: passkeys survive the recovery unless this is a never-verified account being purged (afterReset).
  const passkeysSurvive = !(opts.purgeOtherCredentials && matches[0]!.emailVerified !== true);
  if ((opts.passkeyOnly ?? 'reenrol') === 'reenrol' && passkeysSurvive) {
    if (await isPasskeyOnly(admin, auth, matches[0]!.id)) {
      await sendPasskeyReenrolEmail(admin, auth, matches[0]!.id);
      // Same as after a password reset: whoever held a session no longer does (SESS-AUDIT-03).
      await send('logout', `${admin}/users/${matches[0]!.id}/logout`, { method: 'POST', headers: auth }).then(
        (r) => { if (r.status >= 400) log.error('recovery.keycloak_cleanup_failed', { stage: 'logout', status: r.status }); },
        () => { /* logged by send() */ },
      );
      return 'passkey_email_sent';
    }
  }

  const reset = await send('reset_password', `${admin}/users/${matches[0]!.id}/reset-password`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'password', value: password, temporary: false }),
  });
  if (reset.status === 204 || reset.status === 200) {
    await afterReset(admin, auth, matches[0]!, opts);
    return 'password_set';
  }
  if (reset.status === 400) {
    log.warn('recovery.keycloak_password_rejected', { status: 400 });
    throw new KeycloakAdminError('rejected');
  }
  if (reset.status === 404) throw new KeycloakAdminError('user_not_found');
  log.error('recovery.keycloak_admin_failed', { stage: 'reset_password', status: reset.status });
  throw new KeycloakAdminError('unavailable');
}

export interface PasswordChangeOptions {
  /**
   * Keycloak session id (`sid` claim) of the caller. Every OTHER session of the user is
   * ended afterwards; without it none is, because "which one is mine" is never guessed.
   */
  keepSessionId?: string | undefined;
}

export interface PasswordChangeOutcome {
  /** Sessions ended; null when none was attempted (no sid) or the session list failed. */
  otherSessionsEnded: number | null;
  /**
   * True only when the session list was read and every other session was ended (or already gone):
   * the security notice says "your other sessions were signed out" only then.
   */
  otherSessionsAllEnded: boolean;
}

/**
 * PWD-OTP-01: set the password of the Keycloak user whose id is `userId` (the token `sub`) after
 * the caller proved their mailbox. Unlike resetKeycloakPassword the user is addressed by id, so
 * there is no e-mail search and no "ambiguous" outcome. Same failure kinds, same client.
 * The password is permanent. Required actions and other credentials are left alone: the caller
 * is signed in. Other sessions are then ended best effort (see PasswordChangeOptions).
 */
export async function changeKeycloakPasswordById(
  env: AdminEnv,
  userId: string,
  password: string,
  opts: PasswordChangeOptions = {},
): Promise<PasswordChangeOutcome> {
  const cfg = recoveryClientConfig(env);
  if (!cfg) throw new KeycloakAdminError('unavailable');
  if (!UUID_RE.test(userId)) throw new KeycloakAdminError('user_not_found');
  const admin = `${cfg.base}/admin/realms/${encodeURIComponent(cfg.realm)}`;
  noteRecoveryClientUse(env, { operation: 'password_change', clientId: cfg.clientId, userId });
  const token = await serviceToken(cfg);
  const auth = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  const base = `${admin}/users/${userId}`;

  const found = await send('find_user', base, { method: 'GET', headers: auth });
  if (found.status === 404) throw new KeycloakAdminError('user_not_found');
  if (found.status !== 200) {
    log.error('password_change.keycloak_admin_failed', { stage: 'find_user', status: found.status });
    throw new KeycloakAdminError('unavailable');
  }
  const user = parseJson('find_user', found.text) as { id?: unknown; enabled?: unknown } | null;
  if (!user || user.id !== userId || user.enabled === false) throw new KeycloakAdminError('user_not_found');

  const reset = await send('reset_password', `${base}/reset-password`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'password', value: password, temporary: false }),
  });
  if (reset.status === 400) {
    log.warn('password_change.keycloak_password_rejected', { status: 400 });
    throw new KeycloakAdminError('rejected');
  }
  if (reset.status === 404) throw new KeycloakAdminError('user_not_found');
  if (reset.status !== 204 && reset.status !== 200) {
    log.error('password_change.keycloak_admin_failed', { stage: 'reset_password', status: reset.status });
    throw new KeycloakAdminError('unavailable');
  }

  const sessions = await endOtherSessions(admin, auth, userId, opts.keepSessionId);
  return { otherSessionsEnded: sessions.ended, otherSessionsAllEnded: sessions.complete };
}

/** Best effort: the password is already set, so a failure is logged and swallowed. */
async function endOtherSessions(
  admin: string,
  auth: Record<string, string>,
  userId: string,
  keep: string | undefined,
): Promise<{ ended: number | null; complete: boolean }> {
  if (!keep) return { ended: null, complete: false };
  try {
    const list = await send('sessions', `${admin}/users/${userId}/sessions`, { method: 'GET', headers: auth });
    if (list.status !== 200) {
      log.error('password_change.sessions_failed', { stage: 'list', status: list.status });
      return { ended: null, complete: false };
    }
    const sessions = parseJson('sessions', list.text);
    let ended = 0;
    let complete = true;
    for (const s of Array.isArray(sessions) ? sessions : []) {
      const id = (s as { id?: unknown }).id;
      if (typeof id !== 'string' || !SESSION_ID_RE.test(id) || id === keep) continue;
      const del = await send('end_session', `${admin}/sessions/${encodeURIComponent(id)}`, { method: 'DELETE', headers: auth });
      if (del.status === 204 || del.status === 200 || del.status === 404) ended++;
      else {
        complete = false;
        log.error('password_change.sessions_failed', { stage: 'delete', status: del.status });
      }
    }
    return { ended, complete };
  } catch {
    return { ended: null, complete: false }; // KeycloakAdminError already logged by send()/parseJson()
  }
}

/**
 * IDP-01: true when the user has at least one passkey and no password. Fails closed: when the list cannot be
 * read the recovery stops with `unavailable` instead of setting a password it may not be allowed to set.
 */
async function isPasskeyOnly(admin: string, auth: Record<string, string>, userId: string): Promise<boolean> {
  const res = await send('credentials', `${admin}/users/${userId}/credentials`, { method: 'GET', headers: auth });
  if (res.status === 404) throw new KeycloakAdminError('user_not_found');
  if (res.status !== 200) {
    log.error('recovery.keycloak_admin_failed', { stage: 'credentials', status: res.status });
    throw new KeycloakAdminError('unavailable');
  }
  const list = parseJson('credentials', res.text);
  if (!Array.isArray(list)) throw new KeycloakAdminError('unavailable');
  const types = list.map((c) => (c as { type?: unknown })?.type);
  return types.includes(PASSKEY_CREDENTIAL_TYPE) && !types.includes('password');
}

/**
 * IDP-01: Keycloak e-mails the user (at the address Keycloak holds for that id) a link to register a new
 * passkey, valid PASSKEY_REENROL_LIFESPAN_S. The link lands on Keycloak's own page; nothing here sets a secret.
 */
async function sendPasskeyReenrolEmail(admin: string, auth: Record<string, string>, userId: string): Promise<void> {
  const qs = new URLSearchParams({ lifespan: String(PASSKEY_REENROL_LIFESPAN_S) });
  const res = await send('execute_actions_email', `${admin}/users/${userId}/execute-actions-email?${qs}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify([PASSKEY_ENROLMENT_ACTION]),
  });
  if (res.status === 204 || res.status === 200) return;
  if (res.status === 404) throw new KeycloakAdminError('user_not_found');
  log.error('recovery.keycloak_admin_failed', { stage: 'execute_actions_email', status: res.status });
  throw new KeycloakAdminError('unavailable');
}

/**
 * Best effort once the password is set (a failure here must not turn a
 * successful recovery into an error; it is logged for the operator):
 *  - drop the pending passkey-enrolment required action, otherwise a user
 *    without WebAuthn support loops on the enrolment page after signing in;
 *  - for a never-verified account, delete other credentials;
 *  - end every session of the account (verified or not).
 */
async function afterReset(
  admin: string,
  auth: Record<string, string>,
  user: { id: string; emailVerified?: boolean; requiredActions?: unknown },
  opts: ResetOptions,
): Promise<void> {
  const base = `${admin}/users/${user.id}`;
  const attempt = async (stage: string, run: () => Promise<{ status: number }>) => {
    try {
      const { status } = await run();
      if (status >= 400) {
        log.error('recovery.keycloak_cleanup_failed', { stage, status });
        if (opts.requireCleanup) throw new KeycloakAdminError('unavailable');
      }
    } catch {
      if (opts.requireCleanup) throw new KeycloakAdminError('unavailable');
      /* already logged by send() */
    }
  };

  const actions = Array.isArray(user.requiredActions) ? (user.requiredActions as unknown[]) : [];
  if (actions.includes(PASSKEY_ENROLMENT_ACTION)) {
    await attempt('required_actions', () =>
      send('required_actions', base, {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requiredActions: actions.filter((a) => a !== PASSKEY_ENROLMENT_ACTION) }),
      }),
    );
  }

  if (opts.purgeOtherCredentials && user.emailVerified !== true) {
    try {
      const list = await send('credentials', `${base}/credentials`, { method: 'GET', headers: auth });
      if (opts.requireCleanup && list.status !== 200) throw new KeycloakAdminError('unavailable');
      const creds = list.status === 200 ? parseJson('credentials', list.text) : [];
      if (opts.requireCleanup && !Array.isArray(creds)) throw new KeycloakAdminError('unavailable');
      for (const c of Array.isArray(creds) ? creds : []) {
        const id = (c as { id?: unknown }).id;
        if ((c as { type?: unknown }).type === 'password' || typeof id !== 'string' || !UUID_RE.test(id)) continue;
        await attempt('delete_credential', () => send('delete_credential', `${base}/credentials/${id}`, { method: 'DELETE', headers: auth }));
      }
    } catch {
      if (opts.requireCleanup) throw new KeycloakAdminError('unavailable');
      /* logged */
    }
  }

  // Whoever knew the old password, or held a session, no longer gets in: recovery ends every session of
  // the account, verified or not (SESS-AUDIT-03, ASVS 7.4.3), the way the signed-in change ends the others.
  // There is no `sid` to keep here: the caller proved the mailbox, not a session. This also revokes the
  // refresh tokens of those sessions.
  await attempt('logout', () => send('logout', `${base}/logout`, { method: 'POST', headers: auth }));
}

// ---------------------------------------------------------------------------
// ACC-01: account deletion (docs/design/ACCOUNT-DELETION.md, sections 5 and 6)
//
// The same service account and the same role (realm-management/manage-users): no new role is asked for.
// Every call is addressed by the Keycloak user id (the token `sub`), never by e-mail, and every one is
// idempotent: a user that is already gone answers 404 and that counts as done, so a retry (or the
// sweeper) can repeat any step. Anything other than success or 404 is `unavailable`.
// ---------------------------------------------------------------------------

async function prepare(env: AdminEnv): Promise<{ admin: string; auth: Record<string, string> }> {
  const cfg = recoveryClientConfig(env);
  if (!cfg) throw new KeycloakAdminError('unavailable');
  const admin = `${cfg.base}/admin/realms/${encodeURIComponent(cfg.realm)}`;
  const token = await serviceToken(cfg);
  return { admin, auth: { Authorization: `Bearer ${token}`, Accept: 'application/json' } };
}

/** Read-only resolution for recovery before the first successful app login. */
export async function findRecoveryIdentity(env: AdminEnv, email: string): Promise<{ id: string; email: string } | null> {
  const { admin, auth } = await prepare(env);
  noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: recoveryClientConfig(env)!.clientId });
  const res = await send('find_user', `${admin}/users?${new URLSearchParams({ email, exact: 'true', max: '5' })}`, {
    method: 'GET', headers: auth,
  });
  if (res.status !== 200) throw new KeycloakAdminError('unavailable');
  const list = parseJson('find_user', res.text);
  if (!Array.isArray(list)) throw new KeycloakAdminError('unavailable');
  const wanted = email.trim().toLowerCase();
  const matches = list.filter((u): u is { id: string; email: string; enabled: true } =>
    u && typeof u.id === 'string' && UUID_RE.test(u.id) && typeof u.email === 'string'
    && u.email.trim().toLowerCase() === wanted && u.enabled === true);
  if (matches.length > 1) throw new KeycloakAdminError('ambiguous');
  return matches[0] ?? null;
}

/**
 * Does the Keycloak user `userId` exist? A Keycloak `sub` is always a UUID: anything else cannot exist,
 * so it is absent without a call. Throws KeycloakAdminError('unavailable') when Keycloak cannot answer,
 * because "I could not ask" must never be read as "it is gone".
 */
export async function keycloakUserExists(env: AdminEnv, userId: string): Promise<boolean> {
  if (!UUID_RE.test(userId)) return false;
  const { admin, auth } = await prepare(env);
  const res = await send('user_exists', `${admin}/users/${userId}`, { method: 'GET', headers: auth });
  if (res.status === 404) return false;
  if (res.status === 200) return true;
  log.error('account_deletion.keycloak_failed', { stage: 'user_exists', status: res.status });
  throw new KeycloakAdminError('unavailable');
}

/**
 * Every user id of the realm (service accounts included), for the sweeper's comparison with the app's
 * users. Paged; `maxUsers` bounds the work and a realm bigger than that is `unavailable` (the comparison
 * would be wrong, so nothing may be deleted on it).
 */
export async function listKeycloakUserIds(env: AdminEnv, maxUsers = 10_000): Promise<Set<string>> {
  const { admin, auth } = await prepare(env);
  const ids = new Set<string>();
  const page = 100;
  for (let first = 0; ; first += page) {
    const query = new URLSearchParams({ first: String(first), max: String(page), briefRepresentation: 'true' });
    const res = await send('list_users', `${admin}/users?${query}`, { method: 'GET', headers: auth });
    if (res.status !== 200) {
      log.error('account_deletion.keycloak_failed', { stage: 'list_users', status: res.status });
      throw new KeycloakAdminError('unavailable');
    }
    const body = parseJson('list_users', res.text);
    if (!Array.isArray(body)) throw new KeycloakAdminError('unavailable');
    for (const u of body) {
      const id = (u as { id?: unknown }).id;
      if (typeof id === 'string' && UUID_RE.test(id)) ids.add(id);
    }
    if (ids.size > maxUsers) {
      log.error('account_deletion.keycloak_failed', { stage: 'list_users', reason: 'realm larger than the cap' });
      throw new KeycloakAdminError('unavailable');
    }
    if (body.length < page) return ids;
  }
}

/**
 * Step 2 of a deletion: nobody can sign in with the account (enabled=false) and every session and
 * refresh token it holds ends. Returns 'gone' when the user does not exist (nothing to do). Disabling
 * comes first so a session cannot be replaced by a new sign-in between the two calls.
 */
export async function disableKeycloakUser(env: AdminEnv, userId: string): Promise<'disabled' | 'gone'> {
  if (!UUID_RE.test(userId)) return 'gone';
  const { admin, auth } = await prepare(env);
  const base = `${admin}/users/${userId}`;
  const off = await send('disable_user', base, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  if (off.status === 404) return 'gone';
  if (off.status !== 204 && off.status !== 200) {
    log.error('account_deletion.keycloak_failed', { stage: 'disable_user', status: off.status });
    throw new KeycloakAdminError('unavailable');
  }
  const out = await send('logout_user', `${base}/logout`, { method: 'POST', headers: auth });
  if (out.status !== 204 && out.status !== 200 && out.status !== 404) {
    log.error('account_deletion.keycloak_failed', { stage: 'logout_user', status: out.status });
    throw new KeycloakAdminError('unavailable');
  }
  return 'disabled';
}

/**
 * Step 4 of a deletion: remove the Keycloak user (credentials, passkeys, consents and sessions go with it).
 * 204 and 404 are both "done".
 */
export async function deleteKeycloakUser(env: AdminEnv, userId: string): Promise<'deleted' | 'gone'> {
  if (!UUID_RE.test(userId)) return 'gone';
  const { admin, auth } = await prepare(env);
  const res = await send('delete_user', `${admin}/users/${userId}`, { method: 'DELETE', headers: auth });
  if (res.status === 204 || res.status === 200) return 'deleted';
  if (res.status === 404) return 'gone';
  log.error('account_deletion.keycloak_failed', { stage: 'delete_user', status: res.status });
  throw new KeycloakAdminError('unavailable');
}

// ---------------------------------------------------------------------------
// ID-D05: the credentials of a signed-in user (docs/design/PASSKEY-LAST-DELETE.md)
//
// Deleting a passkey goes through the backend (routes/users.ts), which applies the rule "never the last passkey
// of an account that has no password" and needs a recent sign-in. Same service account and role (manage-users).
// Addressed by the Keycloak user id (the token `sub`) and the credential id, both UUIDs, never by e-mail. Nothing
// here logs a credential id: log lines carry the stage and the HTTP status only.
// ---------------------------------------------------------------------------

/** The type of a passkey credential in Keycloak (a WebAuthn credential registered as passwordless). */
export const PASSKEY_CREDENTIAL_TYPE = 'webauthn-passwordless';

export interface KeycloakCredential {
  id: string;
  type: string;
  /**
   * Roadmap 02 (WebAuthn Signal API): the WebAuthn credential id of a passkey or security key, base64url without padding,
   * read from Keycloak's `credentialData`. Absent for any other type and when the data holds no id this code can read.
   */
  webauthnId?: string;
}

/** Keycloak's WebAuthn credential types: passkeys (passwordless) and second-factor security keys share one rpId. */
export function isWebAuthnType(type: string): boolean {
  return type === PASSKEY_CREDENTIAL_TYPE || type === 'webauthn';
}

/** A WebAuthn credential id is 16 to 1023 bytes (WebAuthn Level 3, "credential ID"). */
const WEBAUTHN_ID_MIN_BYTES = 16;
const WEBAUTHN_ID_MAX_BYTES = 1023;

/**
 * The WebAuthn credential id inside Keycloak's `credentialData` (a JSON string with `credentialId`), as base64url without
 * padding, the encoding the Signal API takes. Keycloak's own encoding is not pinned here (standard base64 or base64url,
 * with or without padding): both are decoded and re-encoded, so the answer does not depend on it. Anything that does not
 * decode to 16..1023 bytes is null: an id that is not sure is never sent to a passkey manager.
 */
export function webauthnIdOf(credentialData: unknown): string | null {
  if (typeof credentialData !== 'string' || credentialData.length > 64_000) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(credentialData); } catch { return null; }
  const raw = (parsed as { credentialId?: unknown } | null)?.credentialId;
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/=+$/, '');
  if (text === '' || !/^[A-Za-z0-9+/_-]+$/.test(text) || text.length % 4 === 1) return null;
  if (/[+/]/.test(text) && /[-_]/.test(text)) return null; // two alphabets at once: not an encoding we know
  const bytes = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (bytes.length < WEBAUTHN_ID_MIN_BYTES || bytes.length > WEBAUTHN_ID_MAX_BYTES) return null;
  return bytes.toString('base64url');
}

/**
 * The credentials Keycloak holds for the user (id and type only). A user that does not exist is
 * `user_not_found`; any other failure is `unavailable`, because "I could not ask" is never "there are none".
 */
export async function listKeycloakCredentials(
  env: AdminEnv,
  userId: string,
  operation: 'passkey_delete' | 'passkey_list' = 'passkey_delete',
): Promise<KeycloakCredential[]> {
  if (!UUID_RE.test(userId)) throw new KeycloakAdminError('user_not_found');
  const { admin, auth } = await prepare(env);
  noteRecoveryClientUse(env, { operation, clientId: recoveryClientConfig(env)?.clientId ?? DEFAULT_RECOVERY_CLIENT_ID, userId });
  const res = await send('list_credentials', `${admin}/users/${userId}/credentials`, { method: 'GET', headers: auth });
  if (res.status === 404) throw new KeycloakAdminError('user_not_found');
  if (res.status !== 200) {
    log.error('passkey_delete.keycloak_failed', { stage: 'list_credentials', status: res.status });
    throw new KeycloakAdminError('unavailable');
  }
  const body = parseJson('list_credentials', res.text);
  if (!Array.isArray(body)) throw new KeycloakAdminError('unavailable');
  const out: KeycloakCredential[] = [];
  for (const c of body) {
    const { id, type, credentialData } = (c ?? {}) as { id?: unknown; type?: unknown; credentialData?: unknown };
    if (typeof id !== 'string' || !UUID_RE.test(id) || typeof type !== 'string') continue;
    const webauthnId = isWebAuthnType(type) ? webauthnIdOf(credentialData) : null;
    out.push(webauthnId ? { id, type, webauthnId } : { id, type });
  }
  return out;
}

/**
 * Roadmap 02: what `PublicKeyCredential.signalAllAcceptedCredentials` needs for this user. `credentialIds` are the WebAuthn
 * ids of every WebAuthn credential Keycloak holds for the user (passkeys and security keys, one rpId). `complete` is false
 * when any of them has no id this code can read: the caller must then send nothing, because a list with a hole hides a
 * valid passkey on the device. Same failures as listKeycloakCredentials.
 */
export async function listKeycloakWebAuthnIds(env: AdminEnv, userId: string): Promise<{ credentialIds: string[]; complete: boolean }> {
  const credentials = await listKeycloakCredentials(env, userId, 'passkey_list');
  const webauthn = credentials.filter((c) => isWebAuthnType(c.type));
  const credentialIds = webauthn.flatMap((c) => (c.webauthnId ? [c.webauthnId] : []));
  return { credentialIds, complete: credentialIds.length === webauthn.length };
}

/**
 * One passkey of the user as the account page may show it: id, type, the label the user gave it and when it was
 * registered (ms since the epoch). Nothing else of Keycloak's representation (credentialData, secretData, priority) leaves
 * this function.
 */
export interface KeycloakPasskey {
  id: string;
  type: string;
  userLabel: string | null;
  createdDate: number | null;
}

/**
 * The passkeys Keycloak holds for the user, in Keycloak's order (IDP-03 v2: the SPA token may lose manage-account, so the profile
 * page reads its list here instead of from the Account REST API). Same failures as listKeycloakCredentials.
 */
export async function listKeycloakPasskeys(env: AdminEnv, userId: string): Promise<KeycloakPasskey[]> {
  if (!UUID_RE.test(userId)) throw new KeycloakAdminError('user_not_found');
  const { admin, auth } = await prepare(env);
  noteRecoveryClientUse(env, { operation: 'passkey_list', clientId: recoveryClientConfig(env)?.clientId ?? DEFAULT_RECOVERY_CLIENT_ID, userId });
  const res = await send('list_passkeys', `${admin}/users/${userId}/credentials`, { method: 'GET', headers: auth });
  if (res.status === 404) throw new KeycloakAdminError('user_not_found');
  if (res.status !== 200) {
    log.error('passkey_list.keycloak_failed', { stage: 'list_credentials', status: res.status });
    throw new KeycloakAdminError('unavailable');
  }
  const body = parseJson('list_passkeys', res.text);
  if (!Array.isArray(body)) throw new KeycloakAdminError('unavailable');
  const out: KeycloakPasskey[] = [];
  for (const c of body) {
    const { id, type, userLabel, createdDate } = (c ?? {}) as { id?: unknown; type?: unknown; userLabel?: unknown; createdDate?: unknown };
    if (typeof id !== 'string' || !UUID_RE.test(id) || type !== PASSKEY_CREDENTIAL_TYPE) continue;
    out.push({
      id,
      type,
      userLabel: typeof userLabel === 'string' ? userLabel.slice(0, 255) : null,
      createdDate: typeof createdDate === 'number' && Number.isFinite(createdDate) ? createdDate : null,
    });
  }
  return out;
}

/** Delete one credential of the user. 204 is 'deleted'; 404 is 'gone' (already removed: the result is the same). */
export async function deleteKeycloakCredential(env: AdminEnv, userId: string, credentialId: string): Promise<'deleted' | 'gone'> {
  if (!UUID_RE.test(userId) || !UUID_RE.test(credentialId)) return 'gone';
  const { admin, auth } = await prepare(env);
  const res = await send('delete_credential', `${admin}/users/${userId}/credentials/${credentialId}`, { method: 'DELETE', headers: auth });
  if (res.status === 204 || res.status === 200) return 'deleted';
  if (res.status === 404) return 'gone';
  log.error('passkey_delete.keycloak_failed', { stage: 'delete_credential', status: res.status });
  throw new KeycloakAdminError('unavailable');
}
