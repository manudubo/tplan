import { and, asc, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { activities, bankPlaces, days, destinations, transits, tripCollaborators, tripCovers, trips, users } from '../schema';
import { can, type Role } from './access';
import { PUBLIC_TRANSIT_COLUMNS, withoutOwnerFields } from './transits';
import { WITHOUT_DAY_VERSIONS, WITHOUT_VERSION } from './versioning';
import { nameForOthers } from '../../auth/display-name';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Trip = typeof trips.$inferSelect;

export type CreateTripData = {
  name: string;
  description?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  cover_image_url?: string | null;
  is_public?: boolean;
  /** ISO alpha-2 codes, already validated and upper-cased by the route's schema. */
  countries?: string[];
};

export type UpdateTripData = Partial<CreateTripData>;

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Return all trips belonging to `userId`, newest first.
 */
export async function getTripsByUser(db: Db, userId: number): Promise<Trip[]> {
  return db
    .select()
    .from(trips)
    .where(eq(trips.user_id, userId))
    .orderBy(desc(trips.created_at));
}

/** One stop of a trip's route in the list summary (no days, hotels or activities). */
export type TripRouteStop = Pick<
  typeof destinations.$inferSelect,
  'city_name' | 'lat' | 'lng' | 'order_index' | 'start_date' | 'end_date'
>;

/** A trip row plus what a dashboard card needs, so the list never has to load every trip's tree. */
export type TripListItem = Trip & {
  destination_count: number;
  day_count: number;
  activity_count: number;
  /** Destinations in visiting order. */
  route: TripRouteStop[];
};

/**
 * Add the card summary (counts and ordered route) to `rows`. Constant number of queries whatever the
 * number of trips: the stops (one JOIN) and one grouped count of days/activities, both limited by `scope`.
 */
async function withSummaries<T extends Trip>(db: Db, rows: T[], scope: SQL | undefined): Promise<(T & TripSummary)[]> {
  if (rows.length === 0) return [];

  const stops = await db
    .select({
      trip_id: destinations.trip_id,
      city_name: destinations.city_name,
      lat: destinations.lat,
      lng: destinations.lng,
      order_index: destinations.order_index,
      start_date: destinations.start_date,
      end_date: destinations.end_date,
    })
    .from(destinations)
    .innerJoin(trips, eq(destinations.trip_id, trips.id))
    .where(scope)
    .orderBy(asc(destinations.trip_id), asc(destinations.order_index), asc(destinations.id));

  const totals = await db
    .select({
      trip_id: destinations.trip_id,
      day_count: sql<number>`count(distinct ${days.id})::int`,
      activity_count: sql<number>`count(${activities.id})::int`,
    })
    .from(destinations)
    .innerJoin(trips, eq(destinations.trip_id, trips.id))
    .leftJoin(days, eq(days.destination_id, destinations.id))
    .leftJoin(activities, eq(activities.day_id, days.id))
    .where(scope)
    .groupBy(destinations.trip_id);

  const routeByTrip = new Map<number, TripRouteStop[]>();
  for (const { trip_id, ...stop } of stops) {
    const route = routeByTrip.get(trip_id);
    if (route) route.push(stop);
    else routeByTrip.set(trip_id, [stop]);
  }
  const totalsByTrip = new Map(totals.map((t) => [t.trip_id, t]));

  return rows.map((trip) => {
    const route = routeByTrip.get(trip.id) ?? [];
    const total = totalsByTrip.get(trip.id);
    return {
      ...trip,
      destination_count: route.length,
      day_count: total?.day_count ?? 0,
      activity_count: total?.activity_count ?? 0,
      route,
    };
  });
}

type TripSummary = Omit<TripListItem, keyof Trip>;

/**
 * `getTripsByUser` plus a per-trip summary (counts and ordered route), newest first.
 * Owned trips only: trips shared with the user are `getSharedTripListByUser`.
 */
export async function getTripListByUser(db: Db, userId: number): Promise<TripListItem[]> {
  const rows = await getTripsByUser(db, userId);
  return withSummaries(db, rows, eq(trips.user_id, userId));
}

/** A trip someone else owns and the caller is an accepted collaborator of. */
export type SharedTripListItem = Omit<TripListItem, 'public_slug'> & {
  public_slug: null;
  role: Exclude<Role, 'owner'>;
  /** The owner's display name (never the e-mail). */
  owner_name: string;
};

/**
 * Trips shared with `userId` (accepted invitations only), newest first, with the caller's role and the
 * owner's display name. The public slug is not part of what a collaborator receives.
 */
export async function getSharedTripListByUser(db: Db, userId: number): Promise<SharedTripListItem[]> {
  const rows = await db
    .select({ trip: trips, role: tripCollaborators.role, owner_name: users.name })
    .from(tripCollaborators)
    .innerJoin(trips, eq(trips.id, tripCollaborators.trip_id))
    .innerJoin(users, eq(users.id, trips.user_id))
    .where(and(eq(tripCollaborators.user_id, userId), eq(tripCollaborators.status, 'accepted')))
    .orderBy(desc(trips.created_at));
  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.trip.id);
  const summarised = await withSummaries(
    db,
    rows.map((r) => ({ ...r.trip, public_slug: null })),
    inArray(trips.id, ids),
  );
  const byId = new Map(summarised.map((t) => [t.id, t]));
  return rows.map((r) => ({
    ...(byId.get(r.trip.id) as TripListItem & { public_slug: null }),
    role: r.role,
    owner_name: nameForOthers(r.owner_name), // SV-05
  }));
}

/**
 * Return a single trip with its full nested structure
 * (destinations → hotel + days → activities) and the caller's `role` on it.
 *
 * One statement. Matches the owner or an accepted collaborator; returns undefined for anyone else, so
 * a foreign trip is indistinguishable from a missing one (SEC-22). A collaborator never receives the
 * public slug (only the owner controls and sees the public link).
 */
export async function getTripById(db: Db, tripId: number, userId: number) {
  const result = await db.query.trips.findFirst({
    where: and(
      eq(trips.id, tripId),
      or(
        eq(trips.user_id, userId),
        // Raw names on purpose: the relational query builder re-aliases every column object it finds in a
        // fragment to the root table, which would turn tripCollaborators.trip_id into trips.trip_id.
        sql`exists (select 1 from trip_collaborators tc
                     where tc.trip_id = ${trips.id} and tc.user_id = ${userId} and tc.status = 'accepted')`,
      ),
    ),
    with: {
      destinations: {
        orderBy: [asc(destinations.order_index)],
        with: {
          hotel: true,
          days: {
            orderBy: [asc(days.order_index)],
            with: {
              activities: {
                orderBy: [asc(activities.order_index)],
                // WP-16 "Added by X": who created the place, in the same statement (BUG-14: one statement, one decision).
                with: { author: { columns: { user_id: true }, with: { user: { columns: { name: true } } } } },
              },
            },
          },
        },
      },
      transits: { orderBy: [asc(transits.order_index), asc(transits.id)] },
      // The place bank (0039): ideas without a day, in the order they were added. Members only: getTripBySlug never reads it.
      bank: { orderBy: [asc(bankPlaces.created_at), asc(bankPlaces.id)] },
      // Every accepted collaborator, not only the caller: the caller's role comes from their own row, and the people
      // on the trip decide whose name "Added by" may show.
      collaborators: { where: eq(tripCollaborators.status, 'accepted'), columns: { user_id: true, role: true } },
    },
  });
  if (!result) return undefined;

  const { collaborators, ...withAuthors } = result;
  const role: Role =
    withAuthors.user_id === userId ? 'owner' : (collaborators.find((c) => c.user_id === userId)?.role ?? 'viewer');
  // "Added by X" (WP-16). Privacy rules, all here:
  //  - only the display name (the one collaborators already see in the people list), never the e-mail or the user id;
  //  - only for an author who is the owner or an accepted collaborator of THIS trip right now: a person who left or was
  //    removed shows no name, and neither does an erased account (its name is emptied);
  //  - only when somebody else works on the trip (at least one accepted collaborator): a single-person trip carries
  //    no names at all;
  //  - never on the public page (getTripBySlug is another query and does not read the authors).
  // Places created before migration 0032 have no author row and simply carry no name.
  const onTrip = new Set<number>([withAuthors.user_id, ...collaborators.map((c) => c.user_id)]);
  const showNames = collaborators.length > 0;
  const trip = {
    ...withAuthors,
    destinations: withAuthors.destinations.map((d) => ({
      ...d,
      days: d.days.map((day) => ({
        ...day,
        activities: day.activities.map(({ author, ...place }) => {
          const name = author?.user?.name;
          if (!showNames || !author || !name || !onTrip.has(author.user_id)) return place;
          return { ...place, added_by_name: name, added_by_you: author.user_id === userId };
        }),
      })),
    })),
  };
  // Booking references and prices are the owner's private data (anyone holding a reference can manage the booking).
  const transitRows = can(role, 'owner_data')
    ? trip.transits
    : trip.transits.map(withoutOwnerFields);
  return {
    ...trip,
    transits: transitRows,
    public_slug: can(role, 'share') ? trip.public_slug : null,
    role,
    // True only when somebody else is on the trip: the screens say who may edit, and name who added what, only then.
    ...(showNames ? { shared_with_others: true as const } : {}),
  };
}

/**
 * Create a new trip for `userId` and return the created row.
 */
export async function createTrip(
  db: Db,
  userId: number,
  data: CreateTripData,
): Promise<Trip> {
  const [created] = await db
    .insert(trips)
    .values({
      user_id: userId,
      name: data.name,
      description: data.description ?? null,
      start_date: data.start_date ?? null,
      end_date: data.end_date ?? null,
      cover_image_url: data.cover_image_url ?? null,
      is_public: data.is_public ?? false,
      countries: data.countries ?? [],
    })
    .returning();

  if (!created) throw new Error('createTrip: insert returned no rows');
  return created;
}

/**
 * Update fields on a trip. Ownership is verified via `userId`.
 * Returns the updated row, or undefined when the trip does not exist or is
 * not owned by `userId` (a normal 404, not an exception — M-09).
 */
export async function updateTrip(
  db: Db,
  tripId: number,
  userId: number,
  data: UpdateTripData,
  /** SV-04: the version the client saw (If-Match); undefined = unconditional. A different one writes nothing. */
  expectedVersion?: number,
): Promise<Trip | undefined> {
  // F8: the slug is rotated in the same statement whenever visibility flips, so a link that was
  // shared once is dead after "stop sharing" and a re-share never brings it back. Comparing with
  // the stored value (not just the request) keeps repeated identical PATCHes from rotating it.
  const rotateSlug =
    data.is_public === undefined
      ? {}
      : {
          public_slug: sql`CASE WHEN ${trips.is_public} IS DISTINCT FROM ${data.is_public}::boolean
            THEN gen_random_uuid() ELSE ${trips.public_slug} END`,
        };
  // A link and an uploaded picture are two ways to set ONE cover (0033): choosing a link drops the picture, in the
  // same statement as the link. Clearing the link (null) leaves an uploaded picture alone.
  const dropPicture = typeof data.cover_image_url === 'string' ? { cover_version: null } : {};
  const [updated] = await withConcurrencyRetry('updateTrip', () =>
    db
      .update(trips)
      .set({ ...data, ...rotateSlug, ...dropPicture, version: sql`${trips.version} + 1`, updated_at: new Date() })
      .where(and(eq(trips.id, tripId), eq(trips.user_id, userId), versionIs(expectedVersion)))
      .returning(),
  );
  // The bytes of a replaced picture are removed after: a failure here leaves an unreferenced row, which the next upload
  // or the trip's deletion overwrites or removes, and which no read can reach (reads go through trips.cover_version).
  if (updated && typeof data.cover_image_url === 'string') {
    await db.delete(tripCovers).where(eq(tripCovers.trip_id, tripId));
  }

  return updated;
}

/** Current is_public of a trip the user owns; undefined when it is missing or not theirs. */
export async function getTripIsPublic(db: Db, tripId: number, userId: number): Promise<boolean | undefined> {
  const [row] = await db
    .select({ is_public: trips.is_public })
    .from(trips)
    .where(and(eq(trips.id, tripId), eq(trips.user_id, userId)))
    .limit(1);
  return row?.is_public;
}

/**
 * Revoke the share link of a trip (F8): make it private AND replace its `public_slug` in one
 * statement. Turning `is_public` off alone only pauses the link: the same slug works again the
 * moment the trip is re-shared, so anyone who kept the old link would see it again. After this call
 * the old slug matches no row, so the public route answers it exactly like an unknown slug (404);
 * sharing again publishes the new slug.
 *
 * Returns the updated row, or undefined when the trip does not exist or is not owned by `userId`.
 */
export async function revokeTripShare(
  db: Db,
  tripId: number,
  userId: number,
): Promise<Trip | undefined> {
  const [updated] = await withConcurrencyRetry('revokeTripShare', () =>
    db
      .update(trips)
      .set({ is_public: false, public_slug: crypto.randomUUID(), version: sql`${trips.version} + 1`, updated_at: new Date() })
      .where(and(eq(trips.id, tripId), eq(trips.user_id, userId)))
      .returning(),
  );

  return updated;
}

/**
 * Delete a trip (cascades to destinations → days → activities).
 * Ownership is verified via `userId`; with `expectedVersion` (SV-04) only while the trip is still at that version.
 * True when the trip was removed.
 */
export async function deleteTrip(
  db: Db,
  tripId: number,
  userId: number,
  expectedVersion?: number,
): Promise<boolean> {
  return withConcurrencyRetry('deleteTrip', async () => {
    const rows = await asPgDatabase(db)
      .delete(trips)
      .where(and(eq(trips.id, tripId), eq(trips.user_id, userId), versionIs(expectedVersion)))
      .returning({ id: trips.id });
    return rows.length > 0;
  });
}

/** The trip is still at `expected` (SV-04); no term when the client named no version. */
function versionIs(expected: number | undefined) {
  return expected === undefined ? undefined : eq(trips.version, expected);
}

/**
 * Return a public trip by its UUID slug.
 * Only returns trips with is_public = true.
 *
 * Field exposure (SEC-21):
 *  - `user_id` is projected out: it identifies the owner's internal account
 *    and nothing in the public view uses it.
 *  - Hotel name/coordinates/check-in/out dates and day dates ARE returned on
 *    purpose: sharing the full itinerary is the feature (the owner opts in
 *    per trip via is_public, and the slug is an unguessable UUID).
 *  - Transit legs (TRANSIT-01) are returned like the hotels: the route is part of the itinerary
 *    the owner chose to share. `reference_code` (booking reference) is NOT: it is projected out
 *    of every public leg because holding it lets anyone manage the booking.
 *  - Numeric row ids (trip/destination/day/activity/hotel and their FKs) are
 *    kept: the frontend adapter keys days by id when a date is missing, and
 *    ids grant nothing — every authenticated route re-checks ownership.
 */
export async function getTripBySlug(db: Db, slug: string) {
  return db.query.trips.findFirst({
    columns: { user_id: false, ...WITHOUT_VERSION },
    where: and(eq(trips.public_slug, slug), eq(trips.is_public, true)),
    with: {
      destinations: {
        columns: WITHOUT_VERSION,
        orderBy: [asc(destinations.order_index)],
        with: {
          hotel: { columns: WITHOUT_VERSION },
          days: {
            columns: WITHOUT_DAY_VERSIONS,
            orderBy: [asc(days.order_index)],
            with: {
              activities: {
                columns: WITHOUT_VERSION,
                orderBy: [asc(activities.order_index)],
              },
            },
          },
        },
      },
      transits: {
        columns: PUBLIC_TRANSIT_COLUMNS,
        orderBy: [asc(transits.order_index), asc(transits.id)],
      },
    },
  });
}

// (Sub-table types are exported from their own query files.)
