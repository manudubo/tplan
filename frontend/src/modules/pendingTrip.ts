/**
 * The values of a trip waiting to be created (optimistic create, V4-05). The dashboard stores them and navigates; the editor
 * (pages/trip-edit/pendingCreate.ts) reads them, creates the trip and clears them. Dependency-free on purpose: the dashboard
 * entry imports only this, not the editor's screen.
 *
 * Kept in sessionStorage (this tab only) until the trip exists, so a retry or a reload never loses what was typed. `sent` is
 * set just before the request: a reload while it was in flight then says "we cannot tell" instead of creating a second trip.
 */

export const PENDING_KEY = 'travelmap.pendingTrip';
/** A stash older than this is ignored: nobody is waiting for it any more. */
export const PENDING_MAX_AGE_MS = 10 * 60 * 1000;

/** The place chosen in the create dialog (REF-03): the editor adds it as the trip's first stop once the trip exists. */
export interface PendingDestination {
  city_name: string;
  country: string;
  lat: number;
  lng: number;
}

export interface PendingTrip {
  name: string;
  description: string | null;
  start_date: string | null;
  end_date: string | null;
  /** Absent or null: a trip created by its name only (the name-first form, or no place chosen). */
  destination?: PendingDestination | null;
}

/**
 * The body of POST /trips/:id/destinations for the place chosen in the create dialog: the trip's first stop, over the trip's
 * dates (null when the trip has none), at the editor's default zoom. A geocoder hit without a country gets the editor's
 * placeholder, as the editor's own "Add a destination" does (pages/trip-edit/store.ts).
 */
export interface FirstStopBody {
  city_name: string;
  country: string;
  start_date: string | null;
  end_date: string | null;
  lat: number;
  lng: number;
  zoom_level: number;
  order_index: number;
}

export function firstStopBody(
  d: PendingDestination,
  dates: { start_date: string | null; end_date: string | null },
): FirstStopBody {
  return {
    city_name: d.city_name,
    country: d.country || '\u2014',
    start_date: dates.start_date,
    end_date: dates.end_date,
    lat: d.lat,
    lng: d.lng,
    zoom_level: 12, // DEFAULT_ZOOM of modules/tripAdapter.ts (kept literal: this module imports nothing)
    order_index: 0,
  };
}

function parseDestination(v: unknown): PendingDestination | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Partial<PendingDestination>;
  if (typeof d.city_name !== 'string' || d.city_name === '' || typeof d.country !== 'string') return null;
  if (typeof d.lat !== 'number' || typeof d.lng !== 'number' || !Number.isFinite(d.lat) || !Number.isFinite(d.lng)) return null;
  if (Math.abs(d.lat) > 90 || Math.abs(d.lng) > 180) return null;
  return { city_name: d.city_name, country: d.country, lat: d.lat, lng: d.lng };
}

interface Stash extends PendingTrip { at: number; sent: boolean }

function parse(raw: string | null): Stash | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Stash>;
    if (typeof v.name !== 'string' || v.name === '' || typeof v.at !== 'number') return null;
    const destination = parseDestination(v.destination);
    return {
      name: v.name,
      description: typeof v.description === 'string' ? v.description : null,
      start_date: typeof v.start_date === 'string' ? v.start_date : null,
      end_date: typeof v.end_date === 'string' ? v.end_date : null,
      ...(destination ? { destination } : {}),
      at: v.at,
      sent: v.sent === true,
    };
  } catch {
    return null;
  }
}

/** Keep the typed values for the editor. Returns false when storage is blocked: the caller then creates the trip itself. */
export function stashPendingTrip(trip: PendingTrip, now: number = Date.now()): boolean {
  try {
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ ...trip, at: now, sent: false } satisfies Stash));
    return window.sessionStorage.getItem(PENDING_KEY) !== null;
  } catch {
    return false;
  }
}

export function readPendingTrip(now: number = Date.now()): (PendingTrip & { sent: boolean }) | null {
  let raw: string | null = null;
  try { raw = window.sessionStorage.getItem(PENDING_KEY); } catch { return null; }
  const s = parse(raw);
  if (!s || now - s.at > PENDING_MAX_AGE_MS) return null;
  return {
    name: s.name, description: s.description, start_date: s.start_date, end_date: s.end_date,
    ...(s.destination ? { destination: s.destination } : {}),
    sent: s.sent,
  };
}

export function markPendingSent(): void {
  try {
    const s = parse(window.sessionStorage.getItem(PENDING_KEY));
    if (s) window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ ...s, sent: true }));
  } catch { /* storage blocked: the worst case is no reload protection */ }
}

export function clearPendingTrip(): void {
  try { window.sessionStorage.removeItem(PENDING_KEY); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------------------------------------------------
// A first stop that could not be saved (UX-03). The trip exists, its first stop does not: the editor says so, with why and a
// way to try again (modules/firstStopNotice.ts). When the dashboard created the trip itself (no optimistic create) it hands the
// stop over here before it navigates; the editor takes it once, for that trip only.
// ---------------------------------------------------------------------------------------------------------------------

export const FAILED_STOP_KEY = 'travelmap.firstStopFailed';

/** What the failure was, enough to word it again (modules/failure.ts, serverIssues.quotaText) after a page change. */
export interface StopError {
  status: number | null;
  code: string | null;
  retryAfterSec: number | null;
  quota: { resource: string; maximum: number } | null;
  /** The request never reached the server (no HTTP answer). */
  unreached: boolean;
}

export interface FailedFirstStop {
  tripId: string;
  body: FirstStopBody;
  /** The Idempotency-Key the failed request was sent with: a retry with it never creates the stop twice. */
  key: string;
  error: StopError;
}

/** The parts of a thrown error (ApiError, TypeError, a mock) that say what went wrong. Nothing else is kept. */
export function stopErrorOf(err: unknown): StopError {
  const e = typeof err === 'object' && err !== null
    ? (err as { status?: unknown; code?: unknown; retryAfterSec?: unknown; quota?: { resource?: unknown; maximum?: unknown } | null })
    : null;
  const status = typeof e?.status === 'number' ? e.status : null;
  const q = e?.quota;
  return {
    status,
    code: typeof e?.code === 'string' ? e.code : null,
    retryAfterSec: typeof e?.retryAfterSec === 'number' && Number.isFinite(e.retryAfterSec) ? e.retryAfterSec : null,
    quota: q && typeof q.resource === 'string' && typeof q.maximum === 'number' ? { resource: q.resource, maximum: q.maximum } : null,
    unreached: status === null,
  };
}

export function stashFailedFirstStop(f: FailedFirstStop, now: number = Date.now()): void {
  try { window.sessionStorage.setItem(FAILED_STOP_KEY, JSON.stringify({ ...f, at: now })); } catch { /* blocked: the editor opens on the route, as before */ }
}

/**
 * The failed first stop of `tripId`, once: it is removed as it is read. A stale one (older than the pending create's limit), one
 * for another trip, or a malformed one reads as null. A Retry-After is shortened by the time spent getting here.
 */
export function takeFailedFirstStop(tripId: string, now: number = Date.now()): FailedFirstStop | null {
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(FAILED_STOP_KEY);
    window.sessionStorage.removeItem(FAILED_STOP_KEY);
  } catch { return null; }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<FailedFirstStop> & { at?: unknown };
    if (v.tripId !== tripId || typeof v.at !== 'number' || now - v.at > PENDING_MAX_AGE_MS || now < v.at) return null;
    if (typeof v.key !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(v.key)) return null;
    const b = v.body as Partial<FirstStopBody> | undefined;
    const dest = b ? parseDestination({ city_name: b.city_name, country: b.country, lat: b.lat, lng: b.lng }) : null;
    if (!b || !dest) return null;
    const date = (x: unknown): string | null => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : null);
    const body: FirstStopBody = {
      ...dest,
      start_date: date(b.start_date),
      end_date: date(b.end_date),
      zoom_level: typeof b.zoom_level === 'number' ? b.zoom_level : 12,
      order_index: typeof b.order_index === 'number' ? b.order_index : 0,
    };
    const err = (v.error ?? {}) as Partial<StopError>;
    const waited = (now - v.at) / 1000;
    const retry = typeof err.retryAfterSec === 'number' && err.retryAfterSec - waited > 0 ? Math.ceil(err.retryAfterSec - waited) : null;
    const q = err.quota;
    return {
      tripId,
      body,
      key: v.key,
      error: {
        status: typeof err.status === 'number' ? err.status : null,
        code: typeof err.code === 'string' ? err.code : null,
        retryAfterSec: retry,
        quota: q && typeof q.resource === 'string' && typeof q.maximum === 'number' ? { resource: q.resource, maximum: q.maximum } : null,
        unreached: err.unreached === true,
      },
    };
  } catch {
    return null;
  }
}
