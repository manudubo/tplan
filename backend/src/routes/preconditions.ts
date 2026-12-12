import type { Context } from 'hono';
import type { Db } from '../db';
import type { Role } from '../db/queries/access';
import { etagOf, parseIfMatch, tripHasEditors } from '../db/queries/versioning';
import type { ContextVariables, Env } from '../types';

// ---------------------------------------------------------------------------
// If-Match for the rows people edit together (COLLAB-02, docs/design/COLLABORATION.md section 13.4).
//
//   header present, equal to the stored version  → write, and the response carries the next ETag
//   header present, different (or the row is gone) → 409 `stale_trip`, nothing written
//   header absent, caller is an editor            → 428 `precondition_required`
//   header absent, caller is the owner            → 428 when the trip has an accepted editor (two writers),
//                                                    otherwise written as before (one writer; older clients keep working)
//   header present but not `"<n>"`                → 400 `invalid_if_match`
// ---------------------------------------------------------------------------

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

/** Said to the person, never the server's internals. The frontend maps the code to its own text. */
export const STALE_TRIP_MESSAGE = 'Someone else changed this trip. Reload to see their changes.';

export function staleTripResponse(c: Ctx): Response {
  return c.json({ success: false, error: STALE_TRIP_MESSAGE, code: 'stale_trip' }, 409);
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
    return c.json({ success: false, error: 'If-Match must be the version of the row, in quotes', code: 'invalid_if_match' }, 400);
  }
  if (header.kind === 'none') {
    if (current === null) return { expected: null };
    const twoWriters = role === 'editor' || (role === 'owner' && (await tripHasEditors(db, tripId)));
    if (twoWriters) {
      return c.json(
        { success: false, error: 'Send the version you last saw in If-Match', code: 'precondition_required' },
        428,
      );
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

// ---------------------------------------------------------------------------
// Rows without a version yet (audit 2026-12-12, SV-04): the trip's own facts, its expenses, its base currency and its
// exchange rates. An If-Match on them used to be accepted and ignored, so a client believed it had concurrency control
// it did not have. Until those rows carry a version, a request that sends one is refused with 400 and nothing is
// written; a request without the header works as before. Versioning them is pending (15-estado-ejecucion.md).
// ---------------------------------------------------------------------------

export async function refuseIfMatch(c: Ctx, next: () => Promise<void>): Promise<Response | void> {
  if (c.req.header('if-match') !== undefined) {
    return c.json(
      { success: false, error: 'This resource has no version yet, so If-Match cannot be honoured', code: 'if_match_not_supported' },
      400,
    );
  }
  await next();
}

/**
 * An If-Match that is honoured when sent but not required (a move of a place to another day, SV-02): a malformed one is
 * 400 `invalid_if_match`, a well-formed one is the version the write must still match, none means unconditional.
 */
export function optionalIfMatch(c: Ctx): Response | { expected: number | null } {
  const header = parseIfMatch(c.req.header('if-match'));
  if (header.kind === 'invalid') {
    return c.json({ success: false, error: 'If-Match must be the version of the row, in quotes', code: 'invalid_if_match' }, 400);
  }
  return { expected: header.kind === 'version' ? header.version : null };
}
