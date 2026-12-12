import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// Conditions that a guarded write carries in its own WHERE (audit 2026-12-12: SV-02, B1, DB-03).
//
// - The version: a DELETE that names the version the person saw (If-Match) removes nothing if the row moved on.
// - The permission, again: resolveChain (ownership.ts) reads the caller's role in one statement and the handler writes
//   in another. If the owner removes an editor, or makes them a viewer, between the two, the write must not land.
//   Repeating the check inside the write statement closes that gap down to the statement's own snapshot.
//
// The roles that may edit a trip's content are the ones `can(role, 'edit_content')` allows (access.ts): the owner and
// an accepted editor. write-guard.test.ts pins that the two lists agree.
// ---------------------------------------------------------------------------

export const CONTENT_WRITER_COLLABORATOR_ROLES = ['editor'] as const;

/** The caller is still the owner or an accepted editor of the trip, checked by the write statement itself. */
export function canStillEditContent(tripId: number, userId: number): SQL {
  return sql`EXISTS (
    SELECT 1 FROM trips gt
     WHERE gt.id = ${tripId}
       AND (gt.user_id = ${userId}
            OR EXISTS (SELECT 1 FROM trip_collaborators gc
                        WHERE gc.trip_id = gt.id AND gc.user_id = ${userId}
                          AND gc.status = 'accepted' AND gc.role = 'editor'))
  )`;
}

export interface WriteGuard {
  /** The version the client saw (If-Match); undefined = no version condition. */
  expectedVersion?: number;
  /** Re-check the caller's permission inside the write (DB-03). */
  writer?: { tripId: number; userId: number };
}

/** The extra WHERE terms of a guarded write on a versioned row; undefined terms are dropped by `and`. */
export function guardTerms(version: AnyPgColumn, guard: WriteGuard): SQL | undefined {
  return and(
    guard.expectedVersion === undefined ? undefined : eq(version, guard.expectedVersion),
    guard.writer ? canStillEditContent(guard.writer.tripId, guard.writer.userId) : undefined,
  );
}
