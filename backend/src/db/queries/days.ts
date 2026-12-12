import { and, eq, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { guardTerms, type WriteGuard } from './write-guard';
import { days } from '../schema';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Day = typeof days.$inferSelect;

export type CreateDayData = {
  date: string;
  label?: string | null;
  color_hex?: string | null;
  order_index?: number;
};

export type UpdateDayData = Partial<CreateDayData>;

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Return all days for a given destination, ordered by order_index.
 */
export async function getDaysByDestination(
  db: Db,
  destinationId: number,
): Promise<Day[]> {
  return db
    .select()
    .from(days)
    .where(eq(days.destination_id, destinationId))
    .orderBy(days.order_index);
}

/**
 * Return a single day by id, or undefined if not found.
 */
export async function getDayById(
  db: Db,
  dayId: number,
): Promise<Day | undefined> {
  const results = await db
    .select()
    .from(days)
    .where(eq(days.id, dayId))
    .limit(1);
  return results[0];
}

/**
 * Create a new day inside a destination.
 */
export async function createDay(
  db: Db,
  destinationId: number,
  data: CreateDayData,
): Promise<Day> {
  const [created] = await withConcurrencyRetry('createDay', () =>
    db
      .insert(days)
      .values({
        destination_id: destinationId,
        date: data.date,
        label: data.label ?? null,
        color_hex: data.color_hex ?? null,
        order_index: data.order_index ?? 0,
      })
      .returning(),
  );

  if (!created) throw new Error('createDay: insert returned no rows');
  return created;
}

/**
 * Update mutable fields on a day.
 * Returns undefined when the row is gone (e.g. its trip was deleted after
 * the ownership check) — a normal 404, not an exception (M-09) — or, with `expectedVersion`, when the stored version
 * differs (COLLAB-02: someone else saved first; nothing is written and the route answers 409 `stale_trip`).
 * Every update bumps the version.
 */
export async function updateDay(
  db: Db,
  dayId: number,
  data: UpdateDayData,
  expectedVersion?: number,
  writer?: WriteGuard['writer'],
): Promise<Day | undefined> {
  const [updated] = await withConcurrencyRetry('updateDay', () =>
    db
      .update(days)
      .set({ ...data, version: sql`${days.version} + 1` })
      .where(and(eq(days.id, dayId), guardTerms(days.version, { expectedVersion, writer })))
      .returning(),
  );

  return updated;
}

/**
 * Delete a day (cascades to activities).
 */
/** Deletes a day (cascades). With a guard: only at that version and while the caller may still edit. */
export async function deleteDay(db: Db, dayId: number, guard: WriteGuard = {}): Promise<boolean> {
  const rows = await withConcurrencyRetry('deleteDay', () =>
    asPgDatabase(db).delete(days).where(and(eq(days.id, dayId), guardTerms(days.version, guard))).returning({ id: days.id }),
  );
  return rows.length > 0;
}
