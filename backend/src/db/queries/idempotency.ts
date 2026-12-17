import { sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { detectAtomicity } from './import';
import { withConcurrencyRetry } from '../retry';

// WP-11: `Idempotency-Key` for the creates a phone may send twice (migration 0031, docs/design/mobile-ux-v2/WP-11-change-queue.md).
// One row per (account, key): claimed before the create runs, filled with the response once it succeeded.

/** How long a key keeps answering. Longer than any realistic time a phone stays without a network. */
export const IDEMPOTENCY_TTL_DAYS = 7;
/** Expired rows are removed a few at a time by the claims themselves (indexed), so no job has to run. */
const SWEEP_BATCH = 50;

export interface StoredResponse {
  status: number;
  body: unknown;
  /**
   * BE-08 point 5: the `Location` of the created row, replayed with the body. Kept in the stored JSON under
   * LOCATION_MEMBER (no column, no migration) and taken out again before the body is sent.
   */
  location?: string;
}

/** Where the Location of a stored answer lives inside the `response` JSON. Not a member any API body has. */
export const LOCATION_MEMBER = '__location';

/** The JSON stored for an answer: its body, plus its Location when it has one (an object body only: every 2xx create). */
export function storedJson(response: StoredResponse): unknown {
  const { body, location } = response;
  if (location === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) return body;
  return { ...(body as Record<string, unknown>), [LOCATION_MEMBER]: location };
}

/** A stored row back as an answer. A row stored before point 5 has no Location: it replays without one. */
export function fromStored(status: number, stored: unknown): StoredResponse {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored) || !(LOCATION_MEMBER in stored)) return { status, body: stored };
  const { [LOCATION_MEMBER]: location, ...body } = stored as Record<string, unknown>;
  return typeof location === 'string' ? { status, body, location } : { status, body };
}

export type IdempotentOutcome =
  /** The key was new (or expired): `create` ran. */
  | { kind: 'done'; response: StoredResponse; replayed: false }
  /** The key was already used with this same request: the stored answer, nothing created. */
  | { kind: 'done'; response: StoredResponse; replayed: true }
  /** The key was used before with another request (path or body). */
  | { kind: 'mismatch' }
  /** The first request with this key has not finished (only possible without transactions, i.e. the Neon HTTP driver). */
  | { kind: 'in_progress' };

/** What `create` answers. Only a 2xx answer is stored; anything else releases the key so the caller may try again. */
export type CreateResult = StoredResponse;

type ClaimResult = { kind: 'claimed' } | Exclude<IdempotentOutcome, { kind: 'done'; replayed: false }>;

interface ExistingRow extends Record<string, unknown> {
  request_hash: string;
  status: number | null;
  response: unknown;
}

/**
 * Delete up to one batch of expired keys of every user. claim() calls it on the request path; with row-level security
 * on (migration 0041) a request only sees its own keys, so the account sweeper's pass also calls it on the system handle
 * (node/account-sweep.ts). Returns how many rows went.
 */
export async function sweepExpiredIdempotencyKeys(db: Db): Promise<number> {
  const { rows } = await db.execute(sql`
    DELETE FROM idempotency_keys
     WHERE ctid IN (SELECT ctid FROM idempotency_keys WHERE expires_at < now() LIMIT ${SWEEP_BATCH})
    RETURNING 1`);
  return rows.length;
}

async function claim(db: Db, userId: number, key: string, hash: string): Promise<ClaimResult> {
  // A live row with this key is left alone (the WHERE is false, no row comes back); an expired one is taken over.
  const claimed = await db.execute(sql`
    INSERT INTO idempotency_keys (user_id, key, request_hash)
    VALUES (${userId}, ${key}, ${hash})
    ON CONFLICT (user_id, key) DO UPDATE
       SET request_hash = EXCLUDED.request_hash, status = NULL, response = NULL,
           created_at = now(), expires_at = now() + ${`${IDEMPOTENCY_TTL_DAYS} days`}::interval
     WHERE idempotency_keys.expires_at <= now()
    RETURNING 1 AS claimed`);
  if (claimed.rows.length > 0) {
    await sweepExpiredIdempotencyKeys(db);
    return { kind: 'claimed' };
  }
  const existing = (
    await db.execute<ExistingRow>(sql`
      SELECT request_hash, status, response FROM idempotency_keys WHERE user_id = ${userId} AND key = ${key}`)
  ).rows[0];
  // The row vanished between the two statements (swept after it expired): the caller tries again.
  if (!existing) return { kind: 'in_progress' };
  if (existing.request_hash !== hash) return { kind: 'mismatch' };
  if (existing.status === null) return { kind: 'in_progress' };
  return { kind: 'done', response: fromStored(existing.status, existing.response), replayed: true };
}

async function store(db: Db, userId: number, key: string, response: StoredResponse): Promise<void> {
  await db.execute(sql`
    UPDATE idempotency_keys SET status = ${response.status}, response = ${JSON.stringify(storedJson(response))}::jsonb
     WHERE user_id = ${userId} AND key = ${key}`);
}

async function release(db: Db, userId: number, key: string): Promise<void> {
  await db.execute(sql`DELETE FROM idempotency_keys WHERE user_id = ${userId} AND key = ${key} AND status IS NULL`);
}

const isStored = (r: CreateResult): boolean => r.status >= 200 && r.status < 300;

/**
 * Run `create` at most once for (`userId`, `key`).
 *
 * With transactions (node-postgres, the self-hosted backend) the claim, the create and the stored answer commit
 * together: two requests with one key at the same time are serialised by the unique key (the second waits, then replays),
 * and a crash leaves nothing. Without them (Neon over HTTP) the key is claimed first and filled after the create: a repeat
 * while the first is still running answers `in_progress` (the client retries later), a failed create releases the key,
 * and only a crash in the few milliseconds between the create and the store leaves a key that stays `in_progress` until it
 * expires. `hash` ties the key to one request: the same key with another request is `mismatch`.
 */
export async function runIdempotent(
  db: Db,
  userId: number,
  key: string,
  hash: string,
  create: (db: Db) => Promise<CreateResult>,
): Promise<IdempotentOutcome> {
  if (detectAtomicity(db) === 'transaction') {
    return withConcurrencyRetry('idempotent', () =>
      asPgDatabase(db).transaction(async (tx): Promise<IdempotentOutcome> => {
        const t = tx as unknown as Db;
        const first = await claim(t, userId, key, hash);
        if (first.kind !== 'claimed') return first;
        const response = await create(t);
        if (isStored(response)) await store(t, userId, key, response);
        else await release(t, userId, key);
        return { kind: 'done', response, replayed: false };
      }),
    );
  }
  const first = await claim(db, userId, key, hash);
  if (first.kind !== 'claimed') return first;
  let response: CreateResult;
  try {
    response = await create(db);
  } catch (err) {
    await release(db, userId, key).catch(() => undefined);
    throw err;
  }
  if (isStored(response)) await store(db, userId, key, response);
  else await release(db, userId, key);
  return { kind: 'done', response, replayed: false };
}
