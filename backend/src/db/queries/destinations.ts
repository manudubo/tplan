import { and, eq, asc, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { guardTerms, type WriteGuard } from './write-guard';
import { destinations, hotels, days, activities } from '../schema';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Destination = typeof destinations.$inferSelect;
export type Hotel = typeof hotels.$inferSelect;

export type CreateDestinationData = {
  city_name: string;
  country: string;
  start_date?: string | null;
  end_date?: string | null;
  lat?: string | null;
  lng?: string | null;
  zoom_level?: number | null;
  order_index?: number;
};

export type UpdateDestinationData = Partial<CreateDestinationData>;

export type CreateHotelData = {
  name: string;
  lat?: string | null;
  lng?: string | null;
  check_in_date?: string | null;
  check_out_date?: string | null;
  url?: string | null;
};

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Return all destinations for a given trip, ordered by order_index.
 */
export async function getDestinationsByTrip(
  db: Db,
  tripId: number,
): Promise<Destination[]> {
  return db
    .select()
    .from(destinations)
    .where(eq(destinations.trip_id, tripId))
    .orderBy(destinations.order_index);
}

/**
 * Create a new destination inside a trip.
 */
export async function createDestination(
  db: Db,
  tripId: number,
  data: CreateDestinationData,
): Promise<Destination> {
  const [created] = await withConcurrencyRetry('createDestination', () =>
    db
      .insert(destinations)
      .values({
        trip_id: tripId,
        city_name: data.city_name,
        country: data.country,
        start_date: data.start_date ?? null,
        end_date: data.end_date ?? null,
        lat: data.lat ?? null,
        lng: data.lng ?? null,
        zoom_level: data.zoom_level ?? 12,
        order_index: data.order_index ?? 0,
      })
      .returning(),
  );

  if (!created) throw new Error('createDestination: insert returned no rows');
  return created;
}

/**
 * Update mutable fields on a destination and bump its version (COLLAB-02).
 * Returns undefined when the row is gone (e.g. its trip was deleted after the ownership check) — a normal 404, not an
 * exception (M-09) — or, when `expectedVersion` is given, when the stored version is not that one (someone else saved
 * first): nothing is written then and the route answers 409 `stale_trip`.
 */
export async function updateDestination(
  db: Db,
  destId: number,
  data: UpdateDestinationData,
  expectedVersion?: number,
  writer?: WriteGuard['writer'],
): Promise<Destination | undefined> {
  const [updated] = await withConcurrencyRetry('updateDestination', () =>
    db
      .update(destinations)
      .set({ ...data, version: sql`${destinations.version} + 1` })
      .where(and(eq(destinations.id, destId), guardTerms(destinations.version, { expectedVersion, writer })))
      .returning(),
  );

  return updated;
}

/**
 * Delete a destination (cascades to hotels, days, and activities).
 */
/** Deletes a destination (cascades). With a guard: only at that version and while the caller may still edit. */
export async function deleteDestination(db: Db, destId: number, guard: WriteGuard = {}): Promise<boolean> {
  const rows = await withConcurrencyRetry('deleteDestination', () =>
    asPgDatabase(db)
      .delete(destinations)
      .where(and(eq(destinations.id, destId), guardTerms(destinations.version, guard)))
      .returning({ id: destinations.id }),
  );
  return rows.length > 0;
}

/**
 * Return a destination with its hotel, days, and activities fully populated.
 */
export async function getFullDestination(db: Db, destId: number) {
  return db.query.destinations.findFirst({
    where: eq(destinations.id, destId),
    with: {
      hotel: true,
      days: {
        orderBy: [asc(days.order_index)],
        with: {
          activities: {
            orderBy: [asc(activities.order_index)],
          },
        },
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Hotel helpers (used during destination creation)
// ---------------------------------------------------------------------------

/**
 * Create or replace the hotel for a destination — one atomic statement.
 * Every field is replaced (omitted ones become null), as before; the row id
 * is now stable across replacements. The unique index on destination_id
 * makes concurrent calls converge on a single row (previously delete-then-
 * insert let parallel PUTs leave several hotels).
 */
export async function upsertHotel(
  db: Db,
  destinationId: number,
  data: CreateHotelData,
): Promise<Hotel> {
  const fields = {
    name: data.name,
    lat: data.lat ?? null,
    lng: data.lng ?? null,
    check_in_date: data.check_in_date ?? null,
    check_out_date: data.check_out_date ?? null,
    url: data.url ?? null,
  };
  const [row] = await withConcurrencyRetry('upsertHotel', () =>
    db
      .insert(hotels)
      .values({ destination_id: destinationId, ...fields })
      .onConflictDoUpdate({ target: hotels.destination_id, set: { ...fields, version: sql`${hotels.version} + 1` } })
      .returning(),
  );

  if (!row) throw new Error('upsertHotel: upsert returned no rows');
  return row;
}

/** The hotel of a destination (with its version), or undefined. */
export async function getHotelByDestination(db: Db, destinationId: number): Promise<Hotel | undefined> {
  const [row] = await db.select().from(hotels).where(eq(hotels.destination_id, destinationId)).limit(1);
  return row;
}

/**
 * Replace the hotel only if it is still at `expectedVersion` (COLLAB-02); bumps the version. Undefined when it is not
 * (someone saved first, or the hotel was removed): nothing is written and the route answers 409 `stale_trip`.
 */
export async function replaceHotelIfVersion(
  db: Db,
  destinationId: number,
  data: CreateHotelData,
  expectedVersion: number,
): Promise<Hotel | undefined> {
  const [row] = await withConcurrencyRetry('replaceHotelIfVersion', () =>
    db
      .update(hotels)
      .set({
        name: data.name,
        lat: data.lat ?? null,
        lng: data.lng ?? null,
        check_in_date: data.check_in_date ?? null,
        check_out_date: data.check_out_date ?? null,
        url: data.url ?? null,
        version: sql`${hotels.version} + 1`,
      })
      .where(and(eq(hotels.destination_id, destinationId), eq(hotels.version, expectedVersion)))
      .returning(),
  );
  return row;
}

/**
 * Delete the hotel for a destination, if it exists.
 */
/** Deletes the destination's hotel. With a guard: only at that version and while the caller may still edit. */
export async function deleteHotel(db: Db, destinationId: number, guard: WriteGuard = {}): Promise<boolean> {
  const rows = await withConcurrencyRetry('deleteHotel', () =>
    asPgDatabase(db)
      .delete(hotels)
      .where(and(eq(hotels.destination_id, destinationId), guardTerms(hotels.version, guard)))
      .returning({ id: hotels.id }),
  );
  return rows.length > 0;
}
