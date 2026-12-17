import { eq, sql } from 'drizzle-orm';
import type { Db } from '../index';
import { activities, bankPlaces, days, destinations } from '../schema';
import { problemBody, type ProblemBody } from '../../http/problem';

// ---------------------------------------------------------------------------
// Per-trip quotas (audit 2026-12-12, SV-03 / BE-02). The text limits of 0036 bound one row; these bound how many rows one
// trip may hold, so a script (or a stuck client) cannot grow a trip until GET /trips/:id, the export, the calendar feed
// and the public page become megabytes.
//
// The numbers: 60 stops and 2000 places are the audit's own example (07-backend-api.md, BE-02); 500 days covers a trip
// of more than a year with a few stops sharing a date. Collaborators already had theirs (COLLABORATOR_LIMITS.perTrip,
// 409 `collaborator_limit`, collaborators.ts), now checked under the same lock as the insert.
//
// Each count runs inside withTripWriteLock (trip-write-lock.ts), after the trip row is locked FOR NO KEY UPDATE: two
// creates for the same trip wait for each other, so the second one counts the first and the limit cannot be passed by
// sending them at once. On the Neon HTTP driver (no interactive transactions) count and insert are two statements, the
// same documented window as the rest of the lock.
//
// 200 ideas in the place bank (0039, docs/design/PLACE-BANK.md): ten a day for a three-week trip, more than anyone collects
// before giving them a day. Scheduling an idea counts against `activities`, like any new place.
//
// Answer: 422 problem+json `trip_quota_exceeded`, with the extension members `resource` and `maximum`.
// ---------------------------------------------------------------------------

export const TRIP_QUOTAS = { destinations: 60, days: 500, activities: 2000, bank_places: 200 } as const;

export type QuotaResource = keyof typeof TRIP_QUOTAS;

/** A create that would pass the trip's quota for `resource`. */
export class TripQuotaExceeded {
  readonly maximum: number;
  constructor(readonly resource: QuotaResource) {
    this.maximum = TRIP_QUOTAS[resource];
  }
}

/** How many `resource` rows the trip holds now. */
export async function countTripRows(db: Db, tripId: number, resource: QuotaResource): Promise<number> {
  const count = sql<number>`count(*)::int`;
  if (resource === 'destinations') {
    const [row] = await db.select({ n: count }).from(destinations).where(eq(destinations.trip_id, tripId));
    return row?.n ?? 0;
  }
  if (resource === 'bank_places') {
    const [row] = await db.select({ n: count }).from(bankPlaces).where(eq(bankPlaces.trip_id, tripId));
    return row?.n ?? 0;
  }
  if (resource === 'days') {
    const [row] = await db
      .select({ n: count })
      .from(days)
      .innerJoin(destinations, eq(days.destination_id, destinations.id))
      .where(eq(destinations.trip_id, tripId));
    return row?.n ?? 0;
  }
  const [row] = await db
    .select({ n: count })
    .from(activities)
    .innerJoin(days, eq(activities.day_id, days.id))
    .innerJoin(destinations, eq(days.destination_id, destinations.id))
    .where(eq(destinations.trip_id, tripId));
  return row?.n ?? 0;
}

/**
 * Run `write` (one insert of `resource`) only while the trip is under its quota. Call it inside withTripWriteLock, with the
 * handle the lock gives, so the count and the insert see the same trip.
 */
export async function withinTripQuota<T>(
  db: Db,
  tripId: number,
  resource: QuotaResource,
  write: () => Promise<T>,
): Promise<T | TripQuotaExceeded> {
  if ((await countTripRows(db, tripId, resource)) >= TRIP_QUOTAS[resource]) return new TripQuotaExceeded(resource);
  return write();
}

/** The 422 answer of a create refused by a quota. */
export function quotaProblem(q: TripQuotaExceeded): ProblemBody {
  return problemBody(422, 'trip_quota_exceeded', {
    error: `A trip can have at most ${q.maximum} ${q.resource}`,
    extensions: { resource: q.resource, maximum: q.maximum },
  });
}
