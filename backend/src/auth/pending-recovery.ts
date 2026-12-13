import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import type { Env } from '../types';
import type { EmailLang } from '../email/layout';
import { generateOtpCode, hashOtp, isRecoveryLocked, noteRecoveryFailure, timingSafeCompare } from './otp-core';
import { sendOtpEmail } from './otp-email';
import { OTP_TTL_MS, OTP_MAX_PER_HOUR, OTP_MAX_ATTEMPTS, otpSubjectForKeycloak } from '../db/queries/otp';

/** Identity and destination are obtained from Keycloak, never from anonymous claims. */
export async function issuePendingRecovery(db: Db, env: Env, user: { id: string; email: string }, lang: EmailLang) {
  const email = user.email.trim().toLowerCase();
  const code = generateOtpCode();
  const hash = await hashOtp(code, env.OTP_SECRET);
  // ON CONFLICT serializes issuance: one pending code and a rolling hourly cap per address.
  const { rows } = await db.execute(sql`
    INSERT INTO pending_recovery (email, keycloak_id, code_hash, expires_at)
    VALUES (${email}, ${user.id}, ${hash}, now() + ${OTP_TTL_MS / 1000} * interval '1 second')
    ON CONFLICT (email) DO UPDATE SET
      keycloak_id = EXCLUDED.keycloak_id, code_hash = EXCLUDED.code_hash,
      expires_at = EXCLUDED.expires_at, used_at = NULL, attempts = 0,
      window_started_at = CASE WHEN pending_recovery.window_started_at <= now() - interval '1 hour'
        THEN now() ELSE pending_recovery.window_started_at END,
      issued_count = CASE WHEN pending_recovery.window_started_at <= now() - interval '1 hour'
        THEN 1 ELSE pending_recovery.issued_count + 1 END
    WHERE (pending_recovery.used_at IS NOT NULL OR pending_recovery.expires_at <= now())
      AND (pending_recovery.window_started_at <= now() - interval '1 hour'
        OR pending_recovery.issued_count < ${OTP_MAX_PER_HOUR})
    RETURNING email`);
  if (!rows.length) return;
  try {
    await sendOtpEmail(env, user.email, code, 'recovery', lang);
  } catch (err) {
    await db.execute(sql`UPDATE pending_recovery SET used_at = now()
      WHERE email = ${email} AND code_hash = ${hash}`);
    throw err;
  }
}

/** A well-formed hash no code maps to: compared against when there is nothing to compare, for comparable work. */
const DECOY_HASH = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/**
 * Check `code` against the pending challenge of `email`. `requester` is who is guessing (auth/otp-requester.ts): the
 * AU-02 cap counts per account and requester, and a requester at its cap is refused BEFORE an attempt is spent, so
 * it can neither burn the challenge nor use up the guesses the owner needs (routes/recovery.ts).
 */
export async function consumePendingRecovery(db: Db, env: Env, email: string, code: string, requester: string): Promise<string | null> {
  const wanted = email.trim().toLowerCase();
  const { rows: pending } = await db.execute<{ keycloak_id: string }>(sql`
    SELECT keycloak_id FROM pending_recovery
     WHERE email = ${wanted} AND used_at IS NULL AND expires_at > now() AND attempts < ${OTP_MAX_ATTEMPTS}`);
  const keycloakId = pending[0]?.keycloak_id;
  if (keycloakId !== undefined && (await isRecoveryLocked(db, otpSubjectForKeycloak(keycloakId), requester))) {
    await timingSafeCompare(code, DECOY_HASH, env.OTP_SECRET);
    return null;
  }
  // Bound to the subject checked above: a challenge re-issued for another identity in between matches nothing.
  const { rows } = await db.execute<{ keycloak_id: string; code_hash: string }>(sql`
    UPDATE pending_recovery SET attempts = attempts + 1
    WHERE email = ${wanted} AND used_at IS NULL AND expires_at > now()
      AND attempts < ${OTP_MAX_ATTEMPTS} AND keycloak_id = ${keycloakId ?? ''}
    RETURNING keycloak_id, code_hash`);
  const row = rows[0];
  // Do comparable cryptographic work for unknown/exhausted codes too.
  const matches = await timingSafeCompare(code, row?.code_hash ?? DECOY_HASH, env.OTP_SECRET);
  if (!row) return null;
  if (!matches) {
    // AU-02: the same daily cap as app accounts, keyed by the Keycloak subject the challenge was issued for.
    await noteRecoveryFailure(db, otpSubjectForKeycloak(row.keycloak_id), requester);
    return null;
  }
  const claimed = await db.execute(sql`UPDATE pending_recovery SET used_at = now()
    WHERE email = ${wanted} AND code_hash = ${row.code_hash} AND keycloak_id = ${row.keycloak_id}
      AND used_at IS NULL AND expires_at > now() RETURNING email`);
  return claimed.rows.length ? row.keycloak_id : null;
}
