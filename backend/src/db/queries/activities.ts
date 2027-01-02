import { and, eq, inArray, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { canStillEditContent, guardTerms, type WriteGuard } from './write-guard';
import { activities, activityAuthors, days } from '../schema';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Activity = typeof activities.$inferSelect;

export type CreateActivityData = {
  name: string;
  time?: string | null;
  lat?: string | null;
  lng?: string | null;
  notes?: string | null;
  is_optional?: boolean;
  is_generic?: boolean;
  maps_url?: string | null;
  order_index?: number;
  address?: string | null;
};

export type UpdateActivityData = Partial<CreateActivityData>;

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Return all activities for a given day, ordered by order_index.
 */
export async function getActivitiesByDay(
  db: Db,
  dayId: number,
): Promise<Activity[]> {
  return db
    .select()
    .from(activities)
    .where(eq(activities.day_id, dayId))
    .orderBy(activities.order_index);
}

/**
 * Create a new activity inside a day. With `authorId` (the person making the request) the place also records who
 * created it, for "Added by X" on a shared trip (WP-16, activity_authors). The author row is a separate table so the
 * activity row, and everything that selects it, stays exactly what it was.
 */
export async function createActivity(
  db: Db,
  dayId: number,
  data: CreateActivityData,
  authorId?: number,
): Promise<Activity> {
  const [created] = await withConcurrencyRetry('createActivity', () =>
    db
      .insert(activities)
      .values({
        day_id: dayId,
        name: data.name,
        time: data.time ?? null,
        lat: data.lat ?? null,
        lng: data.lng ?? null,
        notes: data.notes ?? null,
        is_optional: data.is_optional ?? false,
        is_generic: data.is_generic ?? false,
        maps_url: data.maps_url ?? null,
        order_index: data.order_index ?? 0,
        address: data.address ?? null,
      })
      .returning(),
  );

  if (!created) throw new Error('createActivity: insert returned no rows');
  if (authorId !== undefined) {
    await db.insert(activityAuthors).values({ activity_id: created.id, user_id: authorId }).onConflictDoNothing();
  }
  return created;
}

/**
 * Update mutable fields on an activity.
 * Returns undefined when the row is gone (e.g. its trip was deleted after
 * the ownership check) — a normal 404, not an exception (M-09) — or, with `expectedVersion`, when the stored version
 * differs (COLLAB-02: someone else saved first; nothing is written and the route answers 409 `stale_trip`).
 * Every update bumps the version.
 */
export async function updateActivity(
  db: Db,
  actId: number,
  data: UpdateActivityData,
  expectedVersion?: number,
  writer?: WriteGuard['writer'],
): Promise<Activity | undefined> {
  const [updated] = await withConcurrencyRetry('updateActivity', () =>
    db
      .update(activities)
      .set({ ...data, version: sql`${activities.version} + 1` })
      .where(and(eq(activities.id, actId), guardTerms(activities.version, { expectedVersion, writer })))
      .returning(),
  );

  return updated;
}

/**
 * Delete an activity by id.
 */
/** Deletes an activity. With a guard: only at that version and while the caller may still edit. */
export async function deleteActivity(db: Db, actId: number, guard: WriteGuard = {}): Promise<boolean> {
  const rows = await withConcurrencyRetry('deleteActivity', () =>
    asPgDatabase(db)
      .delete(activities)
      .where(and(eq(activities.id, actId), guardTerms(activities.version, guard)))
      .returning({ id: activities.id }),
  );
  return rows.length > 0;
}

/** Thrown when a reorder request does not list the day's activities exactly once. */
export class InvalidActivityOrderError extends Error {
  constructor() {
    super('ordered_ids must list every activity of the day exactly once');
    this.name = 'InvalidActivityOrderError';
  }
}

/**
 * True when `orderedIds` is a permutation of `existingIds`: same size, no
 * duplicates, no foreign ids.
 */
export function isCompleteOrdering(existingIds: number[], orderedIds: number[]): boolean {
  if (orderedIds.length !== existingIds.length) return false;
  const ordered = new Set(orderedIds);
  if (ordered.size !== orderedIds.length) return false;
  return existingIds.every((id) => ordered.has(id));
}

/**
 * SV-04: claim the order of a day's places (days.order_version, 0037). Bumps it when it is still `expected` (null =
 * unconditional) and answers the new version; null when the day is gone or its order moved on. The reorder route runs
 * this and reorderActivities under the trip's write lock, so "compare, bump, reorder" is one step on node-postgres
 * (a refused ordering throws and rolls the bump back; without a transaction releaseDayOrder gives it back).
 */
export async function claimDayOrder(db: Db, dayId: number, expected: number | null): Promise<number | null> {
  const [row] = await asPgDatabase(db)
    .update(days)
    .set({ order_version: sql`${days.order_version} + 1` })
    .where(and(eq(days.id, dayId), expected === null ? undefined : eq(days.order_version, expected)))
    .returning({ order_version: days.order_version });
  return row?.order_version ?? null;
}

/**
 * Undo a claimDayOrder whose reorder did not happen (the list was not the day's places, or the caller lost the right).
 * Inside a transaction the rollback already does this; without one (Neon HTTP) the bump would stay committed and every
 * other client holding the old ETag would get a spurious 409 on its next reorder. Only moves back from `claimed`, a
 * version nobody was told about, so it never undoes someone else's claim.
 */
export async function releaseDayOrder(db: Db, dayId: number, claimed: number): Promise<void> {
  await asPgDatabase(db)
    .update(days)
    .set({ order_version: sql`${days.order_version} - 1` })
    .where(and(eq(days.id, dayId), eq(days.order_version, claimed)));
}

/**
 * Reorder activities within a day.
 *
 * `orderedIds` must contain every activity id that belongs to `dayId`
 * exactly once; otherwise InvalidActivityOrderError is thrown and nothing is
 * written (a partial set would leave duplicate/inconsistent order_index
 * values). Each id receives an order_index equal to its position in the array.
 */
export async function reorderActivities(
  db: Db,
  dayId: number,
  orderedIds: number[],
  guard: Pick<WriteGuard, 'writer'> = {},
): Promise<Activity[]> {
  const existing: { id: number }[] = await db
    .select({ id: activities.id })
    .from(activities)
    .where(eq(activities.day_id, dayId));

  if (!isCompleteOrdering(existing.map((r) => r.id), orderedIds)) {
    throw new InvalidActivityOrderError();
  }
  if (orderedIds.length === 0) return [];

  // Build a SQL CASE expression so we can update all rows in a single query.
  // CASE WHEN id = $1 THEN 0 WHEN id = $2 THEN 1 … ELSE order_index END
  const caseWhen = sql.join(
    orderedIds.map((id, index) => sql`WHEN ${activities.id} = ${id} THEN ${index}`),
    sql` `,
  );

  const updated = await withConcurrencyRetry('reorderActivities', () =>
    db
      .update(activities)
      .set({
        order_index: sql`CASE ${caseWhen} ELSE ${activities.order_index} END`,
      })
      .where(and(eq(activities.day_id, dayId), inArray(activities.id, orderedIds), guardTerms(activities.version, guard)))
      .returning(),
  );

  // Return in the requested order.
  const byId = new Map((updated as Activity[]).map((a) => [a.id, a]));
  return orderedIds.map((id) => byId.get(id)).filter((a): a is Activity => a !== undefined);
}

export type MoveActivityResult = {
  /** The moved activity, with its new day_id and order_index. */
  activity: Activity;
  /** Every activity of the target day, in order. */
  target: Activity[];
  /** Every remaining activity of the day it left, in order. */
  source: Activity[];
};

/** Larger than any real day: "append" once clamped to the target's size. */
const APPEND = 2_147_483_647;

/**
 * Move an activity to another day of the SAME trip, at `index` (0-based,
 * clamped to the end; omitted = append), and renumber both days.
 *
 * One statement, so one transaction on every driver (the Neon HTTP driver has
 * no interactive transactions): the move, the target's renumbering and the
 * source's closing of the gap commit together or not at all. Ownership of the
 * trip is the caller's job; the statement still re-checks that the activity
 * sits on `fromDayId` and that both days belong to `tripId`, so a row that
 * vanished or moved meanwhile yields null (a normal 404), never a half move.
 * Ties in order_index (legacy rows) break by id, so numbering is stable.
 */
export async function moveActivityToDay(
  db: Db,
  p: { tripId: number; actId: number; fromDayId: number; targetDayId: number; index?: number },
  guard: WriteGuard = {},
): Promise<MoveActivityResult | null> {
  const index = Math.max(0, p.index ?? APPEND);
  // Audit 2026-12-12 (SV-02, DB-03): the version the client saw and the caller's permission are re-checked by the
  // statement itself; either failing means nothing moves.
  const versionTerm = guard.expectedVersion === undefined ? sql`` : sql` AND a.version = ${guard.expectedVersion}`;
  const writerTerm = guard.writer ? sql` AND ${canStillEditContent(guard.writer.tripId, guard.writer.userId)}` : sql``;
  const result = await withConcurrencyRetry('moveActivityToDay', async (): Promise<unknown> =>
    db.execute(sql`
      WITH moved AS (
        SELECT a.id FROM activities a
        JOIN days d ON d.id = a.day_id
        JOIN destinations de ON de.id = d.destination_id
        WHERE a.id = ${p.actId} AND a.day_id = ${p.fromDayId} AND de.trip_id = ${p.tripId}${versionTerm}${writerTerm}
      ),
      target AS (
        SELECT d.id FROM days d
        JOIN destinations de ON de.id = d.destination_id
        WHERE d.id = ${p.targetDayId} AND de.trip_id = ${p.tripId}
          AND EXISTS (SELECT 1 FROM moved)
      ),
      tgt_rows AS (
        SELECT a.id, (row_number() OVER (ORDER BY a.order_index, a.id) - 1)::int AS pos
        FROM activities a
        WHERE a.day_id = (SELECT id FROM target) AND a.id <> ${p.actId}
      ),
      slot AS (
        SELECT LEAST(${index}::int, (SELECT count(*) FROM tgt_rows)::int) AS p
      ),
      new_tgt AS (
        SELECT id, CASE WHEN pos >= (SELECT p FROM slot) THEN pos + 1 ELSE pos END AS idx FROM tgt_rows
        UNION ALL
        SELECT id, (SELECT p FROM slot) FROM moved WHERE EXISTS (SELECT 1 FROM target)
      ),
      src_rows AS (
        SELECT a.id, (row_number() OVER (ORDER BY a.order_index, a.id) - 1)::int AS idx
        FROM activities a
        WHERE a.day_id = ${p.fromDayId} AND a.id <> ${p.actId} AND EXISTS (SELECT 1 FROM target)
      ),
      upd_tgt AS (
        UPDATE activities a SET day_id = (SELECT id FROM target), order_index = n.idx
        FROM new_tgt n WHERE a.id = n.id
        RETURNING a.*
      ),
      upd_src AS (
        UPDATE activities a SET order_index = s.idx
        FROM src_rows s WHERE a.id = s.id
        RETURNING a.*
      )
      SELECT * FROM upd_tgt UNION ALL SELECT * FROM upd_src
    `),
  );

  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Activity[];
  const moved = rows.find((r) => r.id === p.actId);
  if (!moved) return null;
  const byIndex = (a: Activity, b: Activity) => a.order_index - b.order_index;
  return {
    activity: moved,
    target: rows.filter((r) => r.day_id === p.targetDayId).sort(byIndex),
    source: rows.filter((r) => r.day_id === p.fromDayId).sort(byIndex),
  };
}
