import { sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { detectAtomicity } from './import';
import { canStillEditContent, CONTENT_WRITER_COLLABORATOR_ROLES } from './write-guard';

// ---------------------------------------------------------------------------
// Creates under the trip's write lock (audit 2026-12-12, DB-03 in creates and in the hotel upsert; SV-03 quotas).
//
// A create reads the caller's role (resolveTrip) in one statement and inserts in another. Updates and deletes close that
// window by repeating the permission inside their own WHERE (write-guard.ts); an INSERT has no WHERE, and a per-trip
// quota ("at most N destinations") is a count that two parallel inserts can both pass. So a create runs in one
// transaction that first takes the trip's write lock:
//
//   1. `SELECT user_id FROM trips WHERE id = $trip FOR NO KEY UPDATE`: creates of one trip run one after the other (the
//      count a quota reads is then exact), a transfer of the trip waits, and after a wait the row is read again, so an
//      owner who handed the trip over is no longer the owner. The FK checks of other inserts take FOR KEY SHARE, which
//      does not conflict, so reads and other trips are not slowed.
//   2. Not the owner: `SELECT 1 FROM trip_collaborators ... role = 'editor' AND status = 'accepted' FOR SHARE`: removing
//      the editor or making them a viewer waits until the create commits, and one already committed is seen, so the
//      insert does not land for someone whose access was just taken away.
//
// Lock order is always trip row first, then children (like a trip DELETE that cascades), so this cannot deadlock against
// the BIZ-07 triggers (0008), which never wait on the trip row.
//
// Without interactive transactions (the Neon HTTP driver of the Workers deployment) the check runs as one statement
// before the insert, as before this change: that window stays there on that deployment only (self-hosted runs
// DB_DRIVER=pg). The same holds for the compare, write and bump of the owner rows' versions (SV-04, budget.ts): on Neon
// HTTP two writes of the same version can both land.
// ---------------------------------------------------------------------------

export type WriterKind = 'content' | 'owner';

/**
 * `gone`: the trip was deleted before the lock was granted (answered like the foreign-key violation it used to be, 409
 * `conflict`, M-09). `not_writer`: the trip is there but the caller may no longer write to it.
 */
export type TripWriteOutcome<T> = { kind: 'ok'; value: T } | { kind: 'not_writer' } | { kind: 'gone' };

type LockResult = 'writer' | 'not_writer' | 'gone';

/** Take the trip's write lock and re-check the caller, inside `handle` (a transaction). */
async function lockAsWriter(handle: Db, tripId: number, userId: number, who: WriterKind): Promise<LockResult> {
  const { rows } = await handle.execute<{ user_id: number }>(
    sql`SELECT user_id FROM trips WHERE id = ${tripId} FOR NO KEY UPDATE`,
  );
  const row = rows[0];
  if (!row) return 'gone';
  if (Number(row.user_id) === userId) return 'writer';
  if (who === 'owner') return 'not_writer';
  const roles = sql.join(
    CONTENT_WRITER_COLLABORATOR_ROLES.map((r) => sql`${r}`),
    sql`, `,
  );
  const collab = await handle.execute(sql`
    SELECT 1 FROM trip_collaborators
     WHERE trip_id = ${tripId} AND user_id = ${userId} AND status = 'accepted' AND role IN (${roles})
     FOR SHARE`);
  return collab.rows.length > 0 ? 'writer' : 'not_writer';
}

/** One statement: is the caller still a writer of the trip? (The fallback without transactions.) */
async function isStillWriter(db: Db, tripId: number, userId: number, who: WriterKind): Promise<boolean> {
  const check =
    who === 'owner'
      ? sql`EXISTS (SELECT 1 FROM trips WHERE id = ${tripId} AND user_id = ${userId})`
      : canStillEditContent(tripId, userId);
  const { rows } = await db.execute<{ ok: boolean }>(sql`SELECT ${check} AS ok`);
  return rows[0]?.ok === true;
}

/**
 * Run `write` while holding the trip's write lock, after checking that `userId` may still write (`content`: owner or
 * accepted editor; `owner`: the owner only). `write` gets the transaction handle and must do all its reads and writes
 * through it. `not_writer` / `gone`: the caller lost the right, or the trip was deleted, between the route's role check
 * and now; nothing was written.
 */
export async function withTripWriteLock<T>(
  db: Db,
  tripId: number,
  userId: number,
  who: WriterKind,
  write: (handle: Db) => Promise<T>,
): Promise<TripWriteOutcome<T>> {
  if (detectAtomicity(db) === 'transaction') {
    return withConcurrencyRetry('tripWriteLock', () =>
      asPgDatabase(db).transaction(async (tx): Promise<TripWriteOutcome<T>> => {
        const t = tx as unknown as Db;
        const lock = await lockAsWriter(t, tripId, userId, who);
        if (lock !== 'writer') return { kind: lock };
        return { kind: 'ok', value: await write(t) };
      }),
    );
  }
  if (!(await isStillWriter(db, tripId, userId, who))) return { kind: 'not_writer' };
  return { kind: 'ok', value: await write(db) };
}
