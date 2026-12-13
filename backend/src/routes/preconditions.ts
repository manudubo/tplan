import type { Context } from 'hono';
import type { Db } from '../db';
import type { Role } from '../db/queries/access';
import { etagOf, parseIfMatch, rowExists, tripHasEditors, type RowRef } from '../db/queries/versioning';
import type { ContextVariables, Env } from '../types';
import { problem } from '../http/problem';
import { apiStatusV2 } from '../http/status-v2';

// ---------------------------------------------------------------------------
// If-Match for the rows people edit together (COLLAB-02, docs/design/COLLABORATION.md section 13.4).
//
//   header present, equal to the stored version  → write, and the response carries the next ETag
//   header present, different                     → 409 `stale_trip`, nothing written (a row gone meanwhile: its 404)
//                                                    (412 with the same `code` under API_STATUS_V2, BE-08 point 7)
//   header absent, caller is an editor            → 428 `precondition_required`
//   header absent, caller is the owner            → 428 when the trip has an accepted editor (two writers),
//                                                    otherwise written as before (one writer; older clients keep working)
//   header present but not `"<n>"`                → 400 `invalid_if_match`
// ---------------------------------------------------------------------------

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

/** Said to the person, never the server's internals. The frontend maps the code to its own text. */
export const STALE_TRIP_MESSAGE = 'Someone else changed this trip. Reload to see their changes.';

/**
 * BE-08 point 7: RFC 9110 section 13.1.1 makes a false If-Match a 412 Precondition Failed. With API_STATUS_V2 the answer is
 * 412; the body keeps `code: stale_trip` (and its type and text), so a client keyed on the code reads it unchanged. Off,
 * it stays the 409 every client knows.
 */
export function staleTripResponse(c: Ctx): Response {
  return problem(c, apiStatusV2(c.env) ? 412 : 409, 'stale_trip', { error: STALE_TRIP_MESSAGE, instance: true });
}

/**
 * Review round 3, item 2: a conditional write (If-Match sent) that matched no row is stale only while the row is still
 * there. When it went away meanwhile (deleted by someone else, a replayed delete of the offline queue) the answer is the
 * route's own `gone` answer (its 404), in both API_STATUS_V2 modes: a version cannot be stale for a row that does not
 * exist, and a client told "reload, someone changed it" would reload to find nothing.
 */
export async function staleOrGone(c: Ctx, db: Db, row: RowRef, gone: () => Response): Promise<Response> {
  return (await rowExists(db, row)) ? staleTripResponse(c) : gone();
}

/**
 * Decide whether a write may go ahead. `current` is the stored version of the row about to change, or null when there is
 * no row to protect (a hotel that does not exist yet): a request that names a version for a row that is not there is
 * stale, and one that names none simply creates it.
 *
 * Returns a ready response to send, or the version the UPDATE must still match (`expected`, null = unconditional).
 */
export async function checkPrecondition(
  c: Ctx,
  db: Db,
  tripId: number,
  role: Role,
  current: number | null,
): Promise<Response | { expected: number | null }> {
  const header = parseIfMatch(c.req.header('if-match'));
  if (header.kind === 'invalid') {
    return problem(c, 400, 'invalid_if_match', { error: 'If-Match must be the version of the row, in quotes' });
  }
  if (header.kind === 'none') {
    if (current === null) return { expected: null };
    const twoWriters = role === 'editor' || (role === 'owner' && (await tripHasEditors(db, tripId)));
    if (twoWriters) {
      return problem(c, 428, 'precondition_required', { error: 'Send the version you last saw in If-Match', instance: true });
    }
    return { expected: null };
  }
  if (current === null || current !== header.version) return staleTripResponse(c);
  return { expected: header.version };
}

/** Put the row's version on the response, so a client that reads headers and one that reads the body agree. */
export function setEtag(c: Ctx, version: number): void {
  c.header('ETag', etagOf(version));
}

/**
 * An If-Match that is honoured when sent but not required: a malformed one is 400 `invalid_if_match`, a well-formed one is
 * the version the write must still match (the write statement compares it), none means unconditional. Used by a move of
 * a place to another day (SV-02) and by the rows only the owner writes (SV-04, 0037): the trip's own facts, the budget
 * (base currency and rates, one version) and each expense. Those once answered any If-Match with 400
 * `if_match_not_supported` (f221ee3), because they had no version to compare.
 */
export function optionalIfMatch(c: Ctx): Response | { expected: number | null } {
  const header = parseIfMatch(c.req.header('if-match'));
  if (header.kind === 'invalid') {
    return problem(c, 400, 'invalid_if_match', { error: 'If-Match must be the version of the row, in quotes' });
  }
  return { expected: header.kind === 'version' ? header.version : null };
}
