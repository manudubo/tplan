import { and, eq } from 'drizzle-orm';
import type { Db } from '../index';
import { tripCollaborators } from '../schema';

// ---------------------------------------------------------------------------
// Optimistic concurrency for the rows people edit (COLLAB-02, docs/design/COLLABORATION.md section 13.4).
//
// Every destination, hotel, day, activity and transit carries an integer `version` (migration 0028) that each
// PATCH/PUT of the row bumps. A client sends the version it last saw as `If-Match: "<n>"`. When the stored version is
// different, someone else changed the row since: the answer is 409 `stale_trip` and nothing is written, so a save never
// silently overwrites another person's change. Per row, not per trip: two people editing different places never
// conflict, and a person's own consecutive saves never conflict with themselves (each response carries the next version).
// ---------------------------------------------------------------------------

/** Columns to leave out of any payload the public or a calendar client reads: the counter is internal. */
export const WITHOUT_VERSION = { version: false } as const;
/** The same for a day, which also carries the version of its places' order (0037, SV-04). */
export const WITHOUT_DAY_VERSIONS = { version: false, order_version: false } as const;

/** What `If-Match` said: a version, nothing, or something this API does not accept. */
export type IfMatch = { kind: 'none' } | { kind: 'version'; version: number } | { kind: 'invalid' };

/**
 * `If-Match: "3"` (or the weak form `W/"3"`). Anything else is invalid, including `*` and a list of tags: this API has
 * exactly one tag per row, and "match anything" would be an unconditional overwrite by another name.
 */
export function parseIfMatch(header: string | null | undefined): IfMatch {
  if (header === undefined || header === null) return { kind: 'none' };
  const match = /^\s*(?:W\/)?"(\d{1,9})"\s*$/.exec(header);
  if (!match) return { kind: 'invalid' };
  return { kind: 'version', version: Number(match[1]) };
}

/** The ETag of a row, in the form `If-Match` sends back. */
export function etagOf(version: number): string {
  return `"${version}"`;
}

/** True when the trip has an accepted editor: more than one person can write, so a write must say what it saw. */
export async function tripHasEditors(db: Db, tripId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: tripCollaborators.id })
    .from(tripCollaborators)
    .where(and(eq(tripCollaborators.trip_id, tripId), eq(tripCollaborators.role, 'editor'), eq(tripCollaborators.status, 'accepted')))
    .limit(1);
  return row !== undefined;
}
