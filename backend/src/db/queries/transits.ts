import { and, asc, eq, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { guardTerms, type WriteGuard } from './write-guard';
import { destinations, transits, type TransitMode } from '../schema';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Transit = typeof transits.$inferSelect;

export type CreateTransitData = {
  from_destination_id: number;
  to_destination_id: number;
  mode: TransitMode;
  carrier?: string | null;
  number?: string | null;
  from_place?: string | null;
  to_place?: string | null;
  /** Local wall-clock time, `YYYY-MM-DDTHH:MM:SS` (see localDateTime in the schemas). */
  depart_at?: string | null;
  arrive_at?: string | null;
  /** User data: never log it. */
  reference_code?: string | null;
  notes?: string | null;
  /** Owner's private data like the budget: both or neither (0030). Minor units + ISO 4217 code. */
  price_minor?: number | null;
  price_currency?: string | null;
  order_index?: number;
};

export type UpdateTransitData = Partial<CreateTransitData>;

/**
 * What the public share payload may carry. The booking reference is personal data of the owner
 * (anyone holding it can manage the booking), so it is projected out; the rest of the leg is as
 * shareable as the hotels (see getTripBySlug).
 */
export const PUBLIC_TRANSIT_COLUMNS = {
  reference_code: false,
  price_minor: false,
  price_currency: false,
  version: false,
} as const;

/** Fields only the owner reads or writes (booking reference, price): dropped for every collaborator. */
export const OWNER_ONLY_TRANSIT_FIELDS = ['reference_code', 'price_minor', 'price_currency'] as const;

export function withoutOwnerFields<T extends object>(row: T): Omit<T, (typeof OWNER_ONLY_TRANSIT_FIELDS)[number]> {
  const rest: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const f of OWNER_ONLY_TRANSIT_FIELDS) delete rest[f];
  return rest as Omit<T, (typeof OWNER_ONLY_TRANSIT_FIELDS)[number]>;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** Legs of a trip in route order. */
export async function getTransitsByTrip(db: Db, tripId: number): Promise<Transit[]> {
  return db
    .select()
    .from(transits)
    .where(eq(transits.trip_id, tripId))
    .orderBy(asc(transits.order_index), asc(transits.id));
}

/** One leg, scoped to its trip. */
export async function getTransit(db: Db, tripId: number, transitId: number): Promise<Transit | undefined> {
  const [row] = await db
    .select()
    .from(transits)
    .where(and(eq(transits.id, transitId), eq(transits.trip_id, tripId)))
    .limit(1);
  return row;
}

/**
 * True when both stops exist and belong to `tripId`. The composite foreign keys enforce the same
 * thing in the database; this lets the route answer a clean 422 instead of a 409.
 */
export async function stopsBelongToTrip(
  db: Db,
  tripId: number,
  stopIds: number[],
): Promise<boolean> {
  const rows = await db
    .select({ id: destinations.id })
    .from(destinations)
    .where(eq(destinations.trip_id, tripId));
  const own = new Set(rows.map((r) => r.id));
  return stopIds.every((id) => own.has(id));
}

export async function createTransit(db: Db, tripId: number, data: CreateTransitData): Promise<Transit> {
  const [created] = await withConcurrencyRetry('createTransit', () =>
    db
      .insert(transits)
      .values({
        trip_id: tripId,
        from_destination_id: data.from_destination_id,
        to_destination_id: data.to_destination_id,
        mode: data.mode,
        carrier: data.carrier ?? null,
        number: data.number ?? null,
        from_place: data.from_place ?? null,
        to_place: data.to_place ?? null,
        depart_at: data.depart_at ?? null,
        arrive_at: data.arrive_at ?? null,
        reference_code: data.reference_code ?? null,
        notes: data.notes ?? null,
        price_minor: data.price_minor ?? null,
        price_currency: data.price_currency ?? null,
        order_index: data.order_index ?? 0,
      })
      .returning(),
  );
  if (!created) throw new Error('createTransit: insert returned no rows');
  return created;
}

/**
 * Returns undefined when the leg is gone (deleted with its trip or stop after the check): a 404; or, with
 * `expectedVersion`, when the stored version differs (COLLAB-02: someone else saved first; 409 `stale_trip`).
 * Every update bumps the version.
 */
export async function updateTransit(
  db: Db,
  tripId: number,
  transitId: number,
  data: UpdateTransitData,
  expectedVersion?: number,
  writer?: WriteGuard['writer'],
): Promise<Transit | undefined> {
  const [updated] = await withConcurrencyRetry('updateTransit', () =>
    db
      .update(transits)
      .set({ ...data, version: sql`${transits.version} + 1` })
      .where(
        and(
          eq(transits.id, transitId),
          eq(transits.trip_id, tripId),
          guardTerms(transits.version, { expectedVersion, writer }),
        ),
      )
      .returning(),
  );
  return updated;
}

/** Deletes a leg of the trip. With a guard: only at that version and while the caller may still edit. */
export async function deleteTransit(db: Db, tripId: number, transitId: number, guard: WriteGuard = {}): Promise<boolean> {
  const rows = await withConcurrencyRetry('deleteTransit', () =>
    asPgDatabase(db)
      .delete(transits)
      .where(and(eq(transits.id, transitId), eq(transits.trip_id, tripId), guardTerms(transits.version, guard)))
      .returning({ id: transits.id }),
  );
  return rows.length > 0;
}
