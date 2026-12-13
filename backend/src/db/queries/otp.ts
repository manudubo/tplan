import { eq, and, gt, lt, isNull, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { emailOtpCodes } from '../schema';

export type OtpRow = typeof emailOtpCodes.$inferSelect;

/** What a code may be used for (email_otp_codes.purpose, migration 0011). */
export type OtpPurpose = OtpRow['purpose'];

export async function getLatestUnexpiredOtp(
  db: Db,
  userId: number,
  purpose: OtpPurpose = 'login',
): Promise<OtpRow | undefined> {
  const now = new Date();
  const results = await db
    .select()
    .from(emailOtpCodes)
    .where(
      and(
        eq(emailOtpCodes.user_id, userId),
        eq(emailOtpCodes.purpose, purpose),
        gt(emailOtpCodes.expires_at, now),
        isNull(emailOtpCodes.used_at),
      ),
    )
    .orderBy(sql`${emailOtpCodes.created_at} DESC`)
    .limit(1);

  return results[0];
}

// ---------------------------------------------------------------------------
// Issuance: otp_pending + per-user hourly cap (BUG-16) + INSERT, atomically
//
// The cap stops the request → burn 5 attempts → request again cycle: it
// bounds guesses to OTP_MAX_PER_HOUR * 5 per user per hour.
//
// SEC-07 follow-up: the pending check, the cap and the INSERT used to be
// three statements, so N parallel requests all passed both checks and N
// codes were issued and emailed. They now run inside one call to the SQL
// function otp_issue() (migration 0009), which takes a per-user advisory
// lock first. One statement = one implicit transaction, so this also holds
// on the Neon HTTP driver (no interactive transactions there).
// ---------------------------------------------------------------------------

export const OTP_MAX_PER_HOUR = 5;
export const OTP_CAP_WINDOW_MS = 60 * 60 * 1000;
export const OTP_TTL_MS = 10 * 60 * 1000;
/**
 * V4-06: how long a freshly mailed code blocks the next one. Before, a pending code blocked a new
 * request until it EXPIRED (10 minutes), so "Resend" showed countdowns of up to ~527 s. Now the
 * block is this long; after it, a new request retires the pending code (it can no longer be used)
 * and mails a fresh one. The abuse bounds are unchanged because they never depended on the block:
 * OTP_MAX_PER_HOUR codes per user per hour, 5 guesses per code (so at most 25 guesses an hour
 * against a 10^6 space), and the per-user / per-address / per-IP route limits.
 */
export const OTP_RESEND_COOLDOWN_S = 60;
/** First key of the per-user pg_advisory_xact_lock(namespace, user_id) in otp_issue(). */
export const OTP_ISSUE_LOCK_NAMESPACE = 7001;

export type OtpIssueResult =
  | { status: 'issued'; otpId: number }
  /** retryAfter: seconds until the pending code expires / the cap window frees a slot (≥ 1). */
  | { status: 'otp_pending' | 'otp_rate_limited'; retryAfter: number };

/**
 * Issue a code for `userId` unless one is pending or the hourly cap is
 * reached — atomically, so concurrent calls for one user issue at most one
 * code and never exceed the cap. Timestamps come from the DB clock.
 */
export async function issueOtp(
  db: Db,
  userId: number,
  codeHash: string,
  purpose: OtpPurpose = 'login',
): Promise<OtpIssueResult> {
  // Resend after the cooldown: retire the pending code, but only while the hourly cap still has
  // room, so a user at the cap keeps the (still valid) code they have instead of losing it.
  // Both the cooldown and the cap are read on the DB clock, in this one statement.
  await db.execute(sql`
    UPDATE email_otp_codes SET used_at = now()
     WHERE user_id = ${userId} AND purpose = ${purpose}
       AND used_at IS NULL AND expires_at > now()
       AND created_at <= now() - make_interval(secs => ${OTP_RESEND_COOLDOWN_S})
       AND (SELECT count(*) FROM email_otp_codes c
             WHERE c.user_id = ${userId} AND c.created_at > now() - make_interval(secs => ${OTP_CAP_WINDOW_MS / 1000}))
           < ${OTP_MAX_PER_HOUR}`);
  const { rows } = await db.execute<{ status: string; otp_id: number | null; retry_after: number | null }>(
    sql`SELECT status, otp_id, retry_after FROM otp_issue(
          ${userId}::integer, ${codeHash}::text, ${OTP_TTL_MS / 1000}::integer,
          ${OTP_MAX_PER_HOUR}::integer, ${OTP_CAP_WINDOW_MS / 1000}::integer, ${purpose}::text)`,
  );
  const row = rows[0];
  if (row?.status === 'issued' && row.otp_id !== null) return { status: 'issued', otpId: row.otp_id };
  if (row?.status === 'otp_pending' && row.retry_after !== null) {
    // The DB reports the time to expiry; the user-facing wait is the rest of the resend cooldown.
    const { rows: wait } = await db.execute<{ s: number | null }>(sql`
      SELECT greatest(1, ceil(extract(epoch FROM max(created_at) + make_interval(secs => ${OTP_RESEND_COOLDOWN_S}) - now())))::integer AS s
        FROM email_otp_codes
       WHERE user_id = ${userId} AND purpose = ${purpose} AND used_at IS NULL AND expires_at > now()`);
    return { status: 'otp_pending', retryAfter: Math.min(row.retry_after, wait[0]?.s ?? row.retry_after) };
  }
  if (row?.status === 'otp_rate_limited' && row.retry_after !== null) {
    return { status: 'otp_rate_limited', retryAfter: row.retry_after };
  }
  throw new Error(`issueOtp: unexpected result ${JSON.stringify(row)}`);
}

// ---------------------------------------------------------------------------
// Verification attempts (SEC-07)
//
// The old flow read `attempts`, checked `< 5` in JS, compared, then
// incremented — N parallel requests all read the same count and all got to
// guess. The check and the increment are now one statement; the route only
// compares the code if this returns a slot.
// ---------------------------------------------------------------------------

export const OTP_MAX_ATTEMPTS = 5;

/**
 * Atomically reserve one verification attempt:
 * `UPDATE ... SET attempts = attempts + 1 WHERE id = $1 AND attempts < 5
 *  AND used_at IS NULL RETURNING attempts`.
 * Returns the new count (1..OTP_MAX_ATTEMPTS), or null when the code is
 * exhausted, already used, or gone — in which case no guess is allowed.
 */
export async function consumeOtpAttempt(db: Db, otpId: number): Promise<number | null> {
  const rows: { attempts: number }[] = await asPgDatabase(db)
    .update(emailOtpCodes)
    .set({ attempts: sql`${emailOtpCodes.attempts} + 1` })
    .where(
      and(
        eq(emailOtpCodes.id, otpId),
        lt(emailOtpCodes.attempts, OTP_MAX_ATTEMPTS),
        isNull(emailOtpCodes.used_at),
      ),
    )
    .returning({ attempts: emailOtpCodes.attempts });
  return rows[0]?.attempts ?? null;
}

export async function markOtpUsed(db: Db, otpId: number): Promise<void> {
  await db
    .update(emailOtpCodes)
    .set({ used_at: new Date() })
    .where(eq(emailOtpCodes.id, otpId));
}

/**
 * Give a claimed code back (used_at = NULL) so the user can retry with it.
 * Only the request that claimed it via markOtpUsedIfUnused may call this,
 * and only when the work that needed the code failed for a reason that is
 * not the user's fault (identity provider down). The attempt it consumed
 * stays consumed. A code that has expired by now stays unusable: expires_at
 * is checked on read.
 */
export async function releaseOtp(db: Db, otpId: number): Promise<void> {
  await db.update(emailOtpCodes).set({ used_at: null }).where(eq(emailOtpCodes.id, otpId));
}

// ---------------------------------------------------------------------------
// Opportunistic cleanup (DATA-01)
//
// Nothing ever purged used/expired codes, so the table grew monotonically.
// Each otp-request now deletes codes that can no longer matter: already
// expired AND issued before the hourly-cap window. Codes inside the window
// must survive — even used/burned ones — or deleting them would reset the
// BUG-16 cap and reopen the request/burn/re-request cycle.
// ---------------------------------------------------------------------------

/** Delete every user's codes that are expired and older than the cap window. Returns rows deleted. */
export async function deleteStaleOtps(db: Db, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - OTP_CAP_WINDOW_MS);
  const deleted = await db
    .delete(emailOtpCodes)
    .where(and(lt(emailOtpCodes.expires_at, cutoff), lt(emailOtpCodes.created_at, cutoff)))
    .returning();
  // Failure windows that ended count as 0 anyway (otpFailuresInWindow, recordOtpFailure): drop them, so the
  // per-requester rows of recovery (one per account and network) do not pile up.
  await db.execute(sql`DELETE FROM otp_failures
    WHERE window_started_at <= now() - ${OTP_FAILURE_WINDOW_HOURS} * interval '1 hour'`);
  return deleted.length;
}

/**
 * Mark the code used only if nothing else did first. Returns false when a
 * concurrent request already consumed it, so one code verifies exactly once.
 */
export async function markOtpUsedIfUnused(db: Db, otpId: number): Promise<boolean> {
  const rows: { id: number }[] = await asPgDatabase(db)
    .update(emailOtpCodes)
    .set({ used_at: new Date() })
    .where(and(eq(emailOtpCodes.id, otpId), isNull(emailOtpCodes.used_at)))
    .returning({ id: emailOtpCodes.id });
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Cumulative failure cap (AU-02, migration 0035)
//
// Per code there are 5 guesses and per hour 5 codes, which left ~600 guesses a day for one account. Failed guesses
// are now also counted per account subject and purpose over a rolling 24-hour window; at the cap the purpose is
// locked until the window ends, whatever code is pending. NIST SP 800-63B 5.2.2 asks for a per-account limit on
// consecutive failures; 10 a day keeps a typo-prone person well inside it and cuts the guess budget 60-fold.
// Subjects: `u:<users.id>` for app accounts, `k:<keycloak id>` for Keycloak-only recovery (no address is stored).
//
// Recovery is the one unauthenticated purpose: anyone who knows an address can have a code issued and guess. Counted
// per account alone, 10 wrong guesses from a stranger locked the owner out of recovery every day. For `recovery` the
// cap is therefore counted per (account, requester), where the requester is a keyed hash of the client network
// (auth/otp-requester.ts); the subject of that row is `<account subject>|r:<hash>`. The account row keeps the total
// across requesters, and past OTP_RECOVERY_ACCOUNT_FAILURES_PER_DAY a requester that already failed
// OTP_RECOVERY_REQUESTER_FAILURES_UNDER_ATTACK times is locked too, so spreading the guesses over many networks buys
// far fewer of them. A clean network (the owner's, usually) always keeps its first guesses.
// ---------------------------------------------------------------------------

export const OTP_MAX_FAILURES_PER_DAY = 10;
export const OTP_FAILURE_WINDOW_HOURS = 24;
/** Recovery failures on one account, all requesters together, past which a requester's allowance shrinks. */
export const OTP_RECOVERY_ACCOUNT_FAILURES_PER_DAY = 50;
/** A requester's allowance while its account is past OTP_RECOVERY_ACCOUNT_FAILURES_PER_DAY. */
export const OTP_RECOVERY_REQUESTER_FAILURES_UNDER_ATTACK = 3;

export const otpSubjectForUser = (userId: number): string => `u:${userId}`;
export const otpSubjectForKeycloak = (keycloakId: string): string => `k:${keycloakId}`;
/** The row of one requester (a keyed hash of its network) on one account; erased with the account by prefix. */
export const otpRequesterSubject = (subject: string, requester: string): string => `${subject}|r:${requester}`;

/** Failed guesses of `subject` for `purpose` in its current window (0 when none, or the window is over). */
export async function otpFailuresInWindow(db: Db, subject: string, purpose: OtpPurpose): Promise<number> {
  const { rows } = await db.execute<{ failures: number }>(sql`
    SELECT CASE WHEN window_started_at > now() - ${OTP_FAILURE_WINDOW_HOURS} * interval '1 hour'
                THEN failures ELSE 0 END AS failures
      FROM otp_failures WHERE subject = ${subject} AND purpose = ${purpose}`);
  return Number(rows[0]?.failures ?? 0);
}

/** True while `subject` has used up its failed guesses for `purpose` in the current window. */
export async function isOtpLocked(db: Db, subject: string, purpose: OtpPurpose): Promise<boolean> {
  const { rows } = await db.execute<{ locked: boolean }>(sql`
    SELECT (failures >= ${OTP_MAX_FAILURES_PER_DAY}
            AND window_started_at > now() - ${OTP_FAILURE_WINDOW_HOURS} * interval '1 hour') AS locked
      FROM otp_failures WHERE subject = ${subject} AND purpose = ${purpose}`);
  return rows[0]?.locked === true;
}

/**
 * Count one failed guess (atomic upsert; a window older than 24 hours starts again at 1).
 * Returns the failures in the current window.
 */
export async function recordOtpFailure(db: Db, subject: string, purpose: OtpPurpose): Promise<number> {
  const { rows } = await db.execute<{ failures: number }>(sql`
    INSERT INTO otp_failures (subject, purpose, window_started_at, failures)
    VALUES (${subject}, ${purpose}, now(), 1)
    ON CONFLICT (subject, purpose) DO UPDATE SET
      failures = CASE WHEN otp_failures.window_started_at <= now() - ${OTP_FAILURE_WINDOW_HOURS} * interval '1 hour'
                      THEN 1 ELSE otp_failures.failures + 1 END,
      window_started_at = CASE WHEN otp_failures.window_started_at <= now() - ${OTP_FAILURE_WINDOW_HOURS} * interval '1 hour'
                      THEN now() ELSE otp_failures.window_started_at END
    RETURNING failures`);
  return Number(rows[0]?.failures ?? 0);
}
