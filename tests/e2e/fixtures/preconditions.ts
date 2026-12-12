/**
 * The If-Match rules of the real backend, for the fakes (mockTripStore, mockBudget). A port of
 * backend/src/routes/preconditions.ts and backend/src/db/queries/versioning.ts (parseIfMatch), kept in step by
 * contracts/api-preconditions.json: backend/src/routes/precondition-contract.test.ts runs its cases against the real
 * handlers and tests/e2e/fake-preconditions.spec.ts runs the same cases against the fakes (audit 2026-12-12, QA-01).
 *
 *   required (checkPrecondition): the rows people edit together, their PATCH, PUT and DELETE
 *     header `"<n>"` equal to the row's version        -> written; a PATCH or PUT answers the next version as ETag
 *     header `"<n>"` different, or the row is gone      -> 409 stale_trip, nothing written
 *     no header, the caller is an editor                -> 428 precondition_required
 *     no header, the owner of a trip that has an editor -> 428 precondition_required
 *     no header, the owner alone                        -> written (one writer)
 *     header that is not `"<n>"` (or W/"<n>")           -> 400 invalid_if_match
 *     (a reorder is `required` too since SV-04, against the day's `order_version`, not the day's `version`)
 *   honoured (honouredIfMatch, SV-04): rows only the owner writes (the trip itself, its budget and rates, an expense)
 *     malformed -> 400 invalid_if_match; `"<n>"` different, or no row -> 409 stale_trip; none -> written (never 428);
 *     a save bumps the version and answers it as ETag
 *   optional (optionalIfMatch): moving a place to another day
 *     malformed -> 400 invalid_if_match; `"<n>"` different from the place's version -> 409; none -> written
 *
 * BE-08 point 7: with API_STATUS_V2 in the environment of the Playwright run, a stale If-Match is 412 (same body), as the
 * backend answers with the same flag (fixtures/contracts.ts apiStatusV2).
 */
import { apiStatusV2 } from './contracts';

export type PreconditionRole = 'owner' | 'editor';

/** Who the fake answers as: the owner alone by default, like every spec before QA-01. */
export interface CallerAs {
  role: PreconditionRole;
  /** The trip has an accepted editor (only matters for the owner: an editor makes two writers by being there). */
  hasEditors?: boolean;
}

export interface Refusal {
  status: 400 | 409 | 412 | 428;
  body: { success: false; error: string; code: string };
}

export type IfMatch = { kind: 'none' } | { kind: 'invalid' } | { kind: 'version'; version: number };

export const STALE_TRIP: Refusal = {
  status: apiStatusV2 ? 412 : 409,
  body: { success: false, error: 'Someone else changed this trip. Reload to see their changes.', code: 'stale_trip' },
};
const INVALID: Refusal = {
  status: 400,
  body: { success: false, error: 'If-Match must be the version of the row, in quotes', code: 'invalid_if_match' },
};
const REQUIRED: Refusal = {
  status: 428,
  body: { success: false, error: 'Send the version you last saw in If-Match', code: 'precondition_required' },
};

/** Same pattern as the backend's parseIfMatch: a quoted decimal of up to 9 digits, weak or strong, spaces around it allowed. */
export function parseIfMatch(header: string | undefined): IfMatch {
  if (header === undefined) return { kind: 'none' };
  const match = /^\s*(?:W\/)?"(\d{1,9})"\s*$/.exec(header);
  if (!match) return { kind: 'invalid' };
  return { kind: 'version', version: Number(match[1]) };
}

/**
 * A write on a versioned row. `current` is the row's version, or null when there is no row to protect (a hotel that
 * does not exist yet). Returns the refusal to answer, or null when the write may go ahead.
 */
export function checkPrecondition(header: string | undefined, as: CallerAs, current: number | null): Refusal | null {
  const sent = parseIfMatch(header);
  if (sent.kind === 'invalid') return INVALID;
  if (sent.kind === 'none') {
    if (current === null) return null;
    const twoWriters = as.role === 'editor' || (as.role === 'owner' && as.hasEditors === true);
    return twoWriters ? REQUIRED : null;
  }
  return current === null || current !== sent.version ? STALE_TRIP : null;
}

/** A write on a row only the owner writes (SV-04): If-Match checked when sent, never required. `current` null = no row yet. */
export function honouredIfMatch(header: string | undefined, current: number | null): Refusal | null {
  const sent = parseIfMatch(header);
  if (sent.kind === 'invalid') return INVALID;
  if (sent.kind === 'version' && (current === null || sent.version !== current)) return STALE_TRIP;
  return null;
}

/** A move: the If-Match is honoured when sent, never required. */
export function optionalIfMatch(header: string | undefined, current: number): Refusal | null {
  const sent = parseIfMatch(header);
  if (sent.kind === 'invalid') return INVALID;
  if (sent.kind === 'version' && sent.version !== current) return STALE_TRIP;
  return null;
}

/** The version a fake row carries (seeds written by hand may have none: the backend starts every row at 1). */
export const versionOf = (row: object): number => Number((row as { version?: unknown }).version ?? 1);

/** The ETag header the backend sets on a successful PATCH or PUT of a versioned row. */
export const etagHeader = (version: number): Record<string, string> => ({ etag: `"${version}"` });
