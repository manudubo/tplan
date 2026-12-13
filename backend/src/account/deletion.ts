import { eq, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../db';
import { users } from '../db/schema';
import { getUserById, type User } from '../db/queries/users';
import { disableKeycloakUser, deleteKeycloakUser, KeycloakAdminError, recoveryClientConfig } from '../auth/keycloak-admin';
import { isDevelopment } from '../config/environment';
import { actorHash } from '../observability/app-events';
import { log } from '../observability/logger';
import type { Env } from '../types';

/**
 * Account deletion (ACC-01). Design, failure table and the decisions of the owner:
 * docs/design/ACCOUNT-DELETION.md. Immediate, no grace period.
 *
 * The order, and why. Every step is one statement or one idempotent call, so the same code runs on
 * the Node pool and on the Neon HTTP driver (which has no interactive transactions), and any step can
 * be repeated by the request, by the sweeper, or after a crash:
 *
 *   1 fence    users.deletion_state = 'deleting', tokens_valid_after = now (RI-01): every token issued
 *              before this instant is refused from now on, so nothing can write into the account
 *   2 disable  Keycloak: enabled=false and end every session (a failure from here on is harmless:
 *              nobody can sign in with a half-deleted account)
 *   3 erase    ONE statement deletes the trips (the cascade removes destinations, hotels, days,
 *              activities and share slugs), the one-time codes and the actor's product events, and
 *              turns the row into a placeholder with no personal field; deletion_state = 'erased'
 *   4 ledger   the Keycloak id is appended to the deletion ledger (a restore of an older backup
 *              deletes it again)
 *   5 delete   Keycloak: the user (credentials, passkeys, consents) is removed
 *   6 finish   deletion_state = 'deleted'. The placeholder row (no personal field, only the Keycloak id)
 *              stays for TOMBSTONE_TTL_MS, longer than an access token lives: the fence of step 1 keeps
 *              refusing a stale token that would otherwise re-create the account from its claims (an
 *              e-mail and a name, written again after the erase). The sweeper purges it afterwards.
 *
 * The data goes before the Keycloak user on purpose: step 2 already makes the person unable to sign in,
 * so erasing next never races a live session, and the placeholder row holds nothing personal to retry
 * from. Keycloak first would leave personal data with no identity able to ask for its removal.
 *
 * Nothing here writes an identifier of the person to a log: lines carry the step and numbers only.
 */

/** The sign-in a deletion needs: at most this old (design section 6; a later ACR step-up replaces it). */
export const REAUTH_MAX_AGE_S = 300;

/**
 * Did the person sign in interactively within REAUTH_MAX_AGE_S? A missing or non-numeric `auth_time` proves
 * nothing: fail closed. A time in the future is clock skew of at most a few seconds on a token Keycloak just
 * issued; anything beyond a minute is refused. Shared by the account deletion and the passkey deletion.
 */
export function hasRecentSignIn(authTime: unknown, nowS: number = Math.floor(Date.now() / 1000)): boolean {
  return typeof authTime === 'number' && Number.isFinite(authTime) && nowS - authTime <= REAUTH_MAX_AGE_S && authTime - nowS <= 60;
}

/** How long the finished placeholder row stays: well past the 5 minutes an access token lives (terraform main.tf). */
export const TOMBSTONE_TTL_MS = 60 * 60 * 1000;

/** After this many failed attempts the sweeper leaves the row alone and reports it. */
export const MAX_DELETION_ATTEMPTS = 10;

export type DeletionStep = 'fence' | 'disable' | 'erase' | 'ledger' | 'delete' | 'finish';

/** Where the Keycloak ids of deleted accounts are kept outside the database (and its backups). */
export interface DeletionLedger {
  /** Append `sub` once (idempotent) and make it durable before resolving. Throws LedgerError on failure. */
  record(sub: string, at: Date): Promise<void>;
}

export class LedgerError extends Error {
  constructor(message = 'deletion ledger write failed') {
    super(message);
    this.name = 'LedgerError';
  }
}

let ledger: DeletionLedger | null = null;

/** Installed once at startup by the Node server (the Worker has no file system). Never by a route. */
export function setDeletionLedger(next: DeletionLedger | null): void {
  ledger = next;
}

/**
 * Can this deployment delete an account without breaking a promise? It needs the Keycloak service
 * account (to end sessions and delete the user) and, outside development, the ledger (so a restore
 * cannot bring the person back). When it cannot, the route answers 503 BEFORE anything is changed.
 */
export function deletionAvailable(env: Partial<Env>): boolean {
  if (!recoveryClientConfig(env as Env)) return false;
  return ledger !== null || isDevelopment(env);
}

/** Test hook: runs after each step finishes; may throw to simulate a crash between two steps. */
let afterStep: ((step: DeletionStep) => void | Promise<void>) | undefined;
export function __setDeletionStepHookForTests(hook: typeof afterStep): void {
  afterStep = hook;
}

/** The row the erase statement was asked about is not (or no longer) in a deletion. */
export class NotInDeletionError extends Error {
  constructor() {
    super('the row is not in a deletion');
    this.name = 'NotInDeletionError';
  }
}

export interface EraseCounts {
  trips: number;
  otp_codes: number;
  events: number;
}

/** Step 1. One UPDATE: idempotent, and the row lock serialises two parallel requests. */
export async function fenceAccount(db: Db, userId: number): Promise<User | undefined> {
  const [row] = await db
    .update(users)
    .set({
      deletion_state: sql`coalesce(${users.deletion_state}, 'deleting')`,
      deletion_requested_at: sql`coalesce(${users.deletion_requested_at}, now())`,
      tokens_valid_after: sql`greatest(coalesce(${users.tokens_valid_after}, now()), now())`,
      updated_at: new Date(),
    })
    .where(eq(users.id, userId))
    .returning();
  return row;
}

/**
 * Step 3. One statement, so it is atomic on every driver. Every DELETE is also guarded by the row's own
 * marker: if the row is not in a deletion (a bug, a wrong id) the statement deletes nothing at all,
 * because a data-modifying CTE runs even when the main UPDATE matches no row.
 */
export async function eraseAccountData(env: Partial<Env>, db: Db, user: Pick<User, 'id' | 'keycloak_id'>): Promise<EraseCounts> {
  const actor = await actorHash(env.EVENTS_HMAC_SECRET, user.keycloak_id);
  const id = user.id;
  const marked = sql`EXISTS (SELECT 1 FROM users WHERE id = ${id} AND deletion_state IN ('deleting', 'erased'))`;
  const { rows } = await db.execute<{ trips: number; otp_codes: number; events: number }>(sql`
    WITH t AS (DELETE FROM trips WHERE user_id = ${id} AND ${marked} RETURNING id),
         o AS (DELETE FROM email_otp_codes WHERE user_id = ${id} AND ${marked} RETURNING id),
         -- Recovery may predate the first app login, so these challenges have no user FK.
         -- Erase by immutable subject, including challenges for an earlier e-mail address.
         p AS (DELETE FROM pending_recovery WHERE keycloak_id = ${user.keycloak_id} AND ${marked} RETURNING email),
         -- AU-02 counters: the account rows and, for recovery, one row per requesting network (<subject>|r:<hash>).
         f AS (DELETE FROM otp_failures
                WHERE (subject IN (${'u:' + String(id)}, ${'k:' + user.keycloak_id})
                       OR starts_with(subject, ${'u:' + String(id) + '|r:'}) OR starts_with(subject, ${'k:' + user.keycloak_id + '|r:'}))
                  AND ${marked} RETURNING subject),
         -- Memberships and pending invitations of the person on OTHER people's trips (COLLAB-01). Their own
         -- trips' rows go with the trip (ON DELETE CASCADE). Without this the placeholder row would keep a
         -- member row, and the display name shown to the other members, until the tombstone is purged.
         c AS (DELETE FROM trip_collaborators WHERE user_id = ${id} AND ${marked} RETURNING id),
         -- "Stop inviting me" (COLLAB-02): the blocks this person set AND the blocks other people set against them.
         b AS (DELETE FROM invitation_blocks WHERE (user_id = ${id} OR blocked_user_id = ${id}) AND ${marked} RETURNING id),
         -- Ownership offers made by or to the person (COLLAB-02). A trip they OWN goes with the trips statement above;
         -- one they handed over is the new owner's and stays.
         x AS (DELETE FROM trip_transfers WHERE (from_user_id = ${id} OR to_user_id = ${id}) AND ${marked} RETURNING trip_id),
         -- Invitations kept for an address that had no verified account (V4-10): the ones naming this person's address
         -- (a third party's data they never answered) and the ones they sent.
         pe AS (DELETE FROM pending_email_invitations
                 WHERE (email = (SELECT lower(btrim(email)) FROM users WHERE id = ${id}) OR invited_by = ${id}) AND ${marked} RETURNING 1),
         e AS (DELETE FROM app_events WHERE ${actor}::text IS NOT NULL AND actor = ${actor}::text AND ${marked} RETURNING id),
         -- Stored answers of retried creates (WP-11, 0031): they hold a copy of an activity or an expense.
         k AS (DELETE FROM idempotency_keys WHERE user_id = ${id} AND ${marked} RETURNING 1),
         -- "Added by" of the places this person created on other people's trips (WP-16, 0032): the places stay, the name goes.
         aa AS (DELETE FROM activity_authors WHERE user_id = ${id} AND ${marked} RETURNING 1),
         -- The planner agent's audit rows and proposals (0038), also those on other people's trips.
         ar AS (DELETE FROM agent_runs WHERE user_id = ${id} AND ${marked} RETURNING 1),
         ap AS (DELETE FROM agent_proposals WHERE user_id = ${id} AND ${marked} RETURNING 1),
         u AS (
           UPDATE users
              SET email = ${`deleted-${id}@invalid`}, name = '', avatar_url = NULL, preferences = '{}'::jsonb,
                  email_verified_at = NULL, block_all_invitations = false, deletion_state = 'erased', updated_at = now()
            WHERE id = ${id} AND deletion_state IN ('deleting', 'erased')
            RETURNING id)
    SELECT (SELECT count(*) FROM t)::int AS trips, (SELECT count(*) FROM c)::int AS collaborations, (SELECT count(*) FROM o)::int AS otp_codes,
           (SELECT count(*) FROM e)::int AS events, (SELECT count(*) FROM b)::int AS blocks, (SELECT count(*) FROM x)::int AS transfers, (SELECT count(*) FROM u)::int AS updated`);
  const row = rows[0] as { trips: number; otp_codes: number; events: number; updated: number } | undefined;
  if (!row || row.updated !== 1) throw new NotInDeletionError();
  return { trips: row.trips, otp_codes: row.otp_codes, events: row.events };
}

/** Step 6. Only a row whose data is already erased can be marked finished; it is kept as a fence (see above). */
async function finishAccount(db: Db, userId: number): Promise<void> {
  await db
    .update(users)
    .set({ deletion_state: 'deleted', updated_at: new Date() })
    .where(sql`${users.id} = ${userId} AND ${users.deletion_state} IN ('erased', 'deleted')`);
}

/** Remove the finished placeholder rows older than TOMBSTONE_TTL_MS. Returns how many went. */
export async function purgeFinishedTombstones(db: Db, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - TOMBSTONE_TTL_MS);
  const rows = await asPgDatabase(db)
    .delete(users)
    .where(sql`${users.deletion_state} = 'deleted' AND ${users.updated_at} < ${cutoff.toISOString()}::timestamptz`)
    .returning({ id: users.id });
  return rows.length;
}

async function noteFailedAttempt(db: Db, userId: number): Promise<void> {
  try {
    await db
      .update(users)
      .set({ deletion_attempts: sql`${users.deletion_attempts} + 1`, updated_at: new Date() })
      .where(eq(users.id, userId));
  } catch {
    // The database is the likely cause of the failure: the sweeper still finds the row by its state.
  }
}

/**
 * Run (or resume) the steps for a user whose row is already fenced. Returns 'deleted' when every step
 * finished and 'deleting' when Keycloak or the ledger could not be used right now (the row stays marked
 * and the sweeper retries). Any other error is a server fault: counted, then rethrown.
 */
export async function continueAccountDeletion(env: Partial<Env>, db: Db, userId: number): Promise<'deleted' | 'deleting'> {
  let step: DeletionStep = 'fence';
  const done = async (s: DeletionStep) => {
    step = s;
    await afterStep?.(s);
  };
  try {
    const user = await getUserById(db, userId);
    if (!user) return 'deleted'; // already finished by another request or by the sweeper
    if (!user.deletion_state) throw new NotInDeletionError();
    if (user.deletion_state === 'deleted') return 'deleted';

    let counts: EraseCounts | undefined;
    if (user.deletion_state === 'deleting') {
      await disableKeycloakUser(env as Env, user.keycloak_id);
      await done('disable');
      counts = await eraseAccountData(env, db, user);
      await done('erase');
    }

    if (ledger) {
      await ledger.record(user.keycloak_id, new Date());
    } else if (!isDevelopment(env)) {
      throw new LedgerError('no deletion ledger configured');
    }
    await done('ledger');

    await deleteKeycloakUser(env as Env, user.keycloak_id);
    await done('delete');

    await finishAccount(db, userId);
    await done('finish');

    log.info('account.deleted', { user_id: userId, ...(counts ?? {}), resumed: counts === undefined });
    return 'deleted';
  } catch (err) {
    // Two requests (or the sweeper) raced and the other one finished first: the person is gone, which is
    // what was asked. Only a row that really is not in a deletion is an error.
    // The finished row stays as a tombstone (state 'deleted'), so "gone" means absent OR finished.
    if (err instanceof NotInDeletionError) {
      const now = await getUserById(db, userId);
      if (!now || now.deletion_state === 'deleted') return 'deleted';
    }
    await noteFailedAttempt(db, userId);
    if (err instanceof KeycloakAdminError || err instanceof LedgerError) {
      log.warn('account_deletion.step_failed', { user_id: userId, after_step: step, kind: err instanceof LedgerError ? 'ledger' : err.kind });
      return 'deleting';
    }
    log.error('account_deletion.step_error', { user_id: userId, after_step: step, error: err });
    throw err;
  }
}

/**
 * Accept a deletion request for `userId`: fence the row (step 1), then run the rest. Safe to call again
 * for the same user at any point: it continues from the recorded state.
 */
export async function deleteAccount(env: Partial<Env>, db: Db, userId: number): Promise<'deleted' | 'deleting'> {
  const fenced = await fenceAccount(db, userId);
  if (!fenced) return 'deleted';
  await afterStep?.('fence');
  return continueAccountDeletion(env, db, userId);
}
