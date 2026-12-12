import { and, asc, eq, sql } from 'drizzle-orm';
import { asPgDatabase, type Db } from '../index';
import { withConcurrencyRetry } from '../retry';
import { activities, days, destinations, transits, tripCalendarFeeds, trips } from '../schema';
import { PUBLIC_TRANSIT_COLUMNS } from './transits';
import { WITHOUT_DAY_VERSIONS, WITHOUT_VERSION } from './versioning';

// ---------------------------------------------------------------------------
// Private calendar subscription feed (EXPORT-02). A row in trip_calendar_feeds exists exactly while the
// owner has the feed on; the token in it is 256 random bits and is the only credential of the public feed.
// Never log a token, never put one in an error message.
// ---------------------------------------------------------------------------

export type CalendarFeed = typeof tripCalendarFeeds.$inferSelect;

/** What the owner's routes may return: the token (it is the owner's link) and when it was issued. */
export type CalendarFeedLink = Pick<CalendarFeed, 'trip_id' | 'token' | 'created_at' | 'rotated_at'>;

const TOKEN_BYTES = 32;
/** 32 bytes in base64url without padding. */
export const CALENDAR_TOKEN_LENGTH = 43;
export const CALENDAR_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A fresh token: 256 bits from the platform CSPRNG, URL-safe. Works on Workers and on Node (no Buffer). */
export function newCalendarToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const linkColumns = {
  trip_id: tripCalendarFeeds.trip_id,
  token: tripCalendarFeeds.token,
  created_at: tripCalendarFeeds.created_at,
  rotated_at: tripCalendarFeeds.rotated_at,
};

/** The trip's feed when it is on, else undefined. Caller has already checked the owner. */
export async function getCalendarLink(db: Db, tripId: number): Promise<CalendarFeedLink | undefined> {
  const [row] = await db.select(linkColumns).from(tripCalendarFeeds).where(eq(tripCalendarFeeds.trip_id, tripId)).limit(1);
  return row;
}

/**
 * Turn the feed on. Idempotent: when it is already on, the existing link is returned unchanged (turning
 * it on twice must not break the calendars already subscribed). `created` says which happened.
 */
export async function enableCalendarFeed(db: Db, tripId: number): Promise<{ link: CalendarFeedLink; created: boolean }> {
  const inserted = await withConcurrencyRetry('enableCalendarFeed', () =>
    asPgDatabase(db)
      .insert(tripCalendarFeeds)
      .values({ trip_id: tripId, token: newCalendarToken() })
      .onConflictDoNothing({ target: tripCalendarFeeds.trip_id })
      .returning(linkColumns),
  );
  if (inserted[0]) return { link: inserted[0], created: true };
  const existing = await getCalendarLink(db, tripId);
  if (existing) return { link: existing, created: false };
  // Turned off between the two statements: try once more.
  const again = await asPgDatabase(db)
    .insert(tripCalendarFeeds)
    .values({ trip_id: tripId, token: newCalendarToken() })
    .onConflictDoNothing({ target: tripCalendarFeeds.trip_id })
    .returning(linkColumns);
  const link = again[0] ?? (await getCalendarLink(db, tripId));
  if (!link) throw new Error('enableCalendarFeed: no row after insert');
  return { link, created: true };
}

/** Replace the token (or create the feed when it was off): the old link has no row to match any more. */
export async function resetCalendarFeed(db: Db, tripId: number): Promise<CalendarFeedLink> {
  const [row] = await withConcurrencyRetry('resetCalendarFeed', () =>
    asPgDatabase(db)
      .insert(tripCalendarFeeds)
      .values({ trip_id: tripId, token: newCalendarToken() })
      .onConflictDoUpdate({
        target: tripCalendarFeeds.trip_id,
        set: { token: newCalendarToken(), rotated_at: new Date() },
      })
      .returning(linkColumns),
  );
  if (!row) throw new Error('resetCalendarFeed: upsert returned no row');
  return row;
}

/** Turn the feed off: the row goes, so the link answers 404 like one that never existed. True when it was on. */
export async function disableCalendarFeed(db: Db, tripId: number): Promise<boolean> {
  const rows = await withConcurrencyRetry('disableCalendarFeed', () =>
    asPgDatabase(db).delete(tripCalendarFeeds).where(eq(tripCalendarFeeds.trip_id, tripId)).returning({ trip_id: tripCalendarFeeds.trip_id }),
  );
  return rows.length > 0;
}

/** The feed a token belongs to, or undefined (unknown, reset or turned off: not told apart). */
export async function findCalendarFeedByToken(db: Db, token: string): Promise<CalendarFeed | undefined> {
  if (!CALENDAR_TOKEN_RE.test(token)) return undefined;
  const [row] = await db.select().from(tripCalendarFeeds).where(eq(tripCalendarFeeds.token, token)).limit(1);
  return row;
}

/**
 * The trip tree the feed is written from. Exactly what a viewer of a public link sees, minus
 * everything that is not the plan: no owner id, no slug, no budget (another table), no collaborators,
 * and the transit legs without their booking reference (PUBLIC_TRANSIT_COLUMNS).
 */
export async function getTripForFeed(db: Db, tripId: number) {
  return db.query.trips.findFirst({
    columns: { name: true },
    where: eq(trips.id, tripId),
    with: {
      destinations: {
        columns: WITHOUT_VERSION,
        orderBy: [asc(destinations.order_index)],
        with: {
          hotel: { columns: WITHOUT_VERSION },
          days: {
            columns: WITHOUT_DAY_VERSIONS,
            orderBy: [asc(days.order_index)],
            with: { activities: { columns: WITHOUT_VERSION, orderBy: [asc(activities.order_index)] } },
          },
        },
      },
      transits: { columns: PUBLIC_TRANSIT_COLUMNS, orderBy: [asc(transits.order_index), asc(transits.id)] },
    },
  });
}

/**
 * Record the hash of the document just built. When it differs from the stored one the content changed:
 * `modified_at` moves to now and that instant becomes Last-Modified and DTSTAMP. A concurrent request that
 * saw the same change loses the conditional UPDATE and reads the instant the winner stored.
 * Returns the instant the current content was first served.
 */
export async function recordFeedContent(db: Db, feed: CalendarFeed, contentHash: string): Promise<Date> {
  if (feed.content_hash === contentHash) return feed.modified_at;
  const [moved] = await asPgDatabase(db)
    .update(tripCalendarFeeds)
    .set({ content_hash: contentHash, modified_at: sql`now()` })
    .where(and(eq(tripCalendarFeeds.trip_id, feed.trip_id), sql`${tripCalendarFeeds.content_hash} IS DISTINCT FROM ${contentHash}`))
    .returning({ modified_at: tripCalendarFeeds.modified_at });
  if (moved) return moved.modified_at;
  const [current] = await db
    .select({ modified_at: tripCalendarFeeds.modified_at })
    .from(tripCalendarFeeds)
    .where(eq(tripCalendarFeeds.trip_id, feed.trip_id))
    .limit(1);
  return current?.modified_at ?? feed.modified_at;
}
