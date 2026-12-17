import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { activities, bankPlaces } from '../schema';
import { createActivity, type Activity } from './activities';
import { guardTerms, type WriteGuard } from './write-guard';

// ---------------------------------------------------------------------------
// The place bank of a trip (0039, docs/design/PLACE-BANK.md): ideas without a day. Ownership and the role are the route's
// job (resolveTrip / resolveTripDay); every statement here still scopes the row to its trip.
// ---------------------------------------------------------------------------

export type BankPlace = typeof bankPlaces.$inferSelect;

export type CreateBankPlaceData = {
  name: string;
  lat?: string | null;
  lng?: string | null;
  notes?: string | null;
  maps_url?: string | null;
  /** 0043: the city of the trip the idea is for; null = the whole trip. The route checks it is a city of this trip. */
  destination_id?: number | null;
};

export type UpdateBankPlaceData = Partial<CreateBankPlaceData>;

/** The ideas of a trip, oldest first (the order they were added in). */
export async function getBankPlaces(db: Db, tripId: number): Promise<BankPlace[]> {
  return db.select().from(bankPlaces).where(eq(bankPlaces.trip_id, tripId)).orderBy(asc(bankPlaces.created_at), asc(bankPlaces.id));
}

/** One idea of the trip, or undefined. */
export async function getBankPlace(db: Db, tripId: number, bankId: number): Promise<BankPlace | undefined> {
  const [row] = await db.select().from(bankPlaces).where(and(eq(bankPlaces.id, bankId), eq(bankPlaces.trip_id, tripId))).limit(1);
  return row;
}

export async function createBankPlace(db: Db, tripId: number, data: CreateBankPlaceData): Promise<BankPlace> {
  const [created] = await withConcurrencyRetry('createBankPlace', () =>
    db
      .insert(bankPlaces)
      .values({
        trip_id: tripId,
        name: data.name,
        lat: data.lat ?? null,
        lng: data.lng ?? null,
        notes: data.notes ?? null,
        maps_url: data.maps_url ?? null,
        destination_id: data.destination_id ?? null,
      })
      .returning(),
  );
  if (!created) throw new Error('createBankPlace: insert returned no rows');
  return created;
}

/**
 * Change an idea (its name, notes, city or place) and bump its version. With a guard: only at that version and while the
 * caller may still edit. Undefined when the idea is gone, at another version, or the caller may no longer edit.
 */
export async function updateBankPlace(db: Db, tripId: number, bankId: number, data: UpdateBankPlaceData, guard: WriteGuard = {}): Promise<BankPlace | undefined> {
  const [updated] = await withConcurrencyRetry('updateBankPlace', () =>
    asPgDatabase(db)
      .update(bankPlaces)
      .set({ ...data, version: sql`${bankPlaces.version} + 1` })
      .where(and(eq(bankPlaces.id, bankId), eq(bankPlaces.trip_id, tripId), guardTerms(bankPlaces.version, guard)))
      .returning(),
  );
  return updated;
}

/** Delete an idea. With a guard: only at that version and while the caller may still edit. */
export async function deleteBankPlace(db: Db, tripId: number, bankId: number, guard: WriteGuard = {}): Promise<boolean> {
  const rows = await withConcurrencyRetry('deleteBankPlace', () =>
    asPgDatabase(db)
      .delete(bankPlaces)
      .where(and(eq(bankPlaces.id, bankId), eq(bankPlaces.trip_id, tripId), guardTerms(bankPlaces.version, guard)))
      .returning({ id: bankPlaces.id }),
  );
  return rows.length > 0;
}

/**
 * Take an idea out of the bank and make it a place of `dayId` at `index` (0-based, clamped; omitted = last). Run it inside
 * withTripWriteLock with the handle the lock gives, after the day was checked to be of this trip and the activities quota
 * was checked: in a transaction the delete and the insert commit together. Null when the idea is gone, is at another
 * version than `guard.expectedVersion`, or the caller may no longer edit: nothing is written then.
 */
export async function scheduleBankPlace(
  db: Db,
  p: { tripId: number; bankId: number; dayId: number; index?: number; authorId: number },
  guard: WriteGuard = {},
): Promise<Activity | null> {
  const [idea] = await db
    .delete(bankPlaces)
    .where(and(eq(bankPlaces.id, p.bankId), eq(bankPlaces.trip_id, p.tripId), guardTerms(bankPlaces.version, guard)))
    .returning();
  if (!idea) return null;

  const others = await db
    .select({ id: activities.id, order_index: activities.order_index })
    .from(activities)
    .where(eq(activities.day_id, p.dayId))
    .orderBy(asc(activities.order_index), asc(activities.id));
  const slot = p.index === undefined ? others.length : Math.min(Math.max(0, p.index), others.length);
  const last = slot === others.length;
  const created = await createActivity(
    db,
    p.dayId,
    { name: idea.name, lat: idea.lat, lng: idea.lng, notes: idea.notes, maps_url: idea.maps_url, order_index: last ? Math.max(-1, ...others.map((o) => o.order_index)) + 1 : slot },
    p.authorId,
  );
  if (last) return created;
  // Somewhere in the middle: the day is numbered 0..n again with the new place at its slot (a legacy day may have gaps or
  // ties in order_index; its order is kept).
  const ids = others.map((o) => o.id);
  ids.splice(slot, 0, created.id);
  const cases = sql.join(ids.map((id, i) => sql`WHEN ${id} THEN ${i}`), sql` `);
  await db
    .update(activities)
    .set({ order_index: sql`CASE ${activities.id} ${cases} ELSE ${activities.order_index} END` })
    .where(and(eq(activities.day_id, p.dayId), inArray(activities.id, ids)));
  return { ...created, order_index: slot };
}

/**
 * Give a place of a day back to the bank, the way back of scheduleBankPlace: in the transaction of withTripWriteLock (run it
 * with the handle the lock gives, after the bank quota was checked) the place is deleted at its version and an idea with
 * its fields is created for its city (`destination_id`), so the two commit together or not at all. What only a place of a
 * day has (time, order, optional and general flags, its author) does not go to the bank. The day keeps the order of the
 * others (a gap in order_index is harmless; the next reorder numbers the day again). Null when the place is gone, is at
 * another version than `guard.expectedVersion`, or the caller may no longer edit: nothing is written then.
 */
export async function unscheduleActivity(
  db: Db,
  p: { tripId: number; actId: number; dayId: number; destinationId: number },
  guard: WriteGuard = {},
): Promise<BankPlace | null> {
  const [place] = await db
    .delete(activities)
    .where(and(eq(activities.id, p.actId), eq(activities.day_id, p.dayId), guardTerms(activities.version, guard)))
    .returning();
  if (!place) return null;
  return createBankPlace(db, p.tripId, {
    name: place.name,
    lat: place.lat,
    lng: place.lng,
    notes: place.notes,
    maps_url: place.maps_url,
    destination_id: p.destinationId,
  });
}
