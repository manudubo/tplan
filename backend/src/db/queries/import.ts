import type { ImportDraft } from '../../validation/import';
import { asPgDatabase, type Db } from '../index';
import { createActivity } from './activities';
import { createDay } from './days';
import { createDestination, upsertHotel } from './destinations';
import { createTrip, deleteTrip, type Trip } from './trips';

// AI-BYOK-01: write a whole validated trip tree (trip -> destinations -> hotel + days -> activities)
// for POST /api/trips/import, reusing the single-row helpers the editor routes use.

/** Day colours cycle through this palette; the draft never chooses one (same hues as the editor). */
export const IMPORT_DAY_COLORS = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#5ac8fa', '#007aff', '#af52de', '#ff2d55'];

export interface ImportedTrip {
  trip: Trip;
  counts: { destinations: number; days: number; activities: number };
}

/**
 * How the tree is made all-or-nothing.
 *  - 'transaction': one database transaction (node-postgres, the self-hosted backend). Any failure
 *    rolls everything back, so nothing is visible half-written.
 *  - 'compensate': the Neon HTTP driver has no interactive transactions, so the rows are written in
 *    order and, if any step fails, the trip row is deleted (its children cascade). A crash between
 *    the failure and that delete would leave a partial trip; the self-hosted driver does not have
 *    this gap.
 */
export type ImportAtomicity = 'transaction' | 'compensate';

/** drizzle-orm/neon-http keeps the `neon()` query function as `$client`; node-postgres keeps a Pool. */
export function detectAtomicity(db: Db): ImportAtomicity {
  return typeof (db as unknown as { $client?: unknown }).$client === 'function' ? 'compensate' : 'transaction';
}

async function writeTree(
  db: Db,
  userId: number,
  draft: ImportDraft,
  onTrip: (tripId: number) => void = () => {},
): Promise<ImportedTrip> {
  const trip = await createTrip(db, userId, {
    name: draft.name,
    description: draft.description ?? null,
    start_date: draft.start_date ?? null,
    end_date: draft.end_date ?? null,
    is_public: false,
    countries: draft.countries,
  });
  onTrip(trip.id);

  const counts = { destinations: 0, days: 0, activities: 0 };
  let colorIndex = 0;
  for (const [di, dest] of draft.destinations.entries()) {
    const created = await createDestination(db, trip.id, {
      city_name: dest.city_name,
      country: dest.country,
      start_date: dest.start_date ?? null,
      end_date: dest.end_date ?? null,
      lat: dest.lat ?? null,
      lng: dest.lng ?? null,
      zoom_level: dest.zoom_level ?? undefined,
      order_index: di,
    });
    counts.destinations++;

    if (dest.hotel) {
      await upsertHotel(db, created.id, {
        name: dest.hotel.name,
        lat: dest.hotel.lat ?? null,
        lng: dest.hotel.lng ?? null,
        check_in_date: dest.hotel.check_in_date ?? null,
        check_out_date: dest.hotel.check_out_date ?? null,
        url: null,
      });
    }

    for (const [yi, day] of dest.days.entries()) {
      const createdDay = await createDay(db, created.id, {
        date: day.date,
        label: day.label ?? null,
        color_hex: IMPORT_DAY_COLORS[colorIndex++ % IMPORT_DAY_COLORS.length]!,
        order_index: yi,
      });
      counts.days++;

      for (const [ai, act] of day.activities.entries()) {
        await createActivity(db, createdDay.id, {
          name: act.name,
          time: act.time ?? null,
          lat: act.lat ?? null,
          lng: act.lng ?? null,
          notes: act.notes ?? null,
          is_optional: act.is_optional ?? false,
          is_generic: false,
          maps_url: null,
          order_index: ai,
          address: act.address ?? null,
        }, userId);
        counts.activities++;
      }
    }
  }
  return { trip, counts };
}

/**
 * Create `draft` for `userId`. Throws whatever the database throws (BIZ-07 date conflicts and the
 * like reach the global error handler unchanged); in either mode nothing stays written on failure.
 */
export async function importTrip(
  db: Db,
  userId: number,
  draft: ImportDraft,
  mode: ImportAtomicity = detectAtomicity(db),
): Promise<ImportedTrip> {
  if (mode === 'transaction') {
    // A Drizzle transaction handle has the same query-builder API as the database handle.
    return asPgDatabase(db).transaction((tx) => writeTree(tx as unknown as Db, userId, draft));
  }

  let tripId: number | null = null;
  try {
    return await writeTree(db, userId, draft, (id) => {
      tripId = id;
    });
  } catch (err) {
    if (tripId !== null) {
      // Children cascade. Best effort: the original error is the one the caller needs to see.
      await deleteTrip(db, tripId, userId).catch(() => undefined);
    }
    throw err;
  }
}
