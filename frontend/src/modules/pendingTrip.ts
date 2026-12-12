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
export function firstStopBody(
  d: PendingDestination,
  dates: { start_date: string | null; end_date: string | null },
): { city_name: string; country: string; start_date: string | null; end_date: string | null; lat: number; lng: number; zoom_level: number; order_index: number } {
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
