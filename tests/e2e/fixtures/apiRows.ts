import { coordinate } from './contracts';

/**
 * Row builders for fake API bodies, shaped exactly like the real backend's rows
 * (contracts/api-fidelity.json `shapes`, proven against the real backend by contract-api.spec.ts and
 * against these builders by fake-fidelity.spec.ts): every column present, nullable ones null, and
 * Postgres `numeric` coordinates as STRINGS. Pass numbers for coordinates; they are converted the
 * way the wire carries them. Fakes should build trips with these instead of literals.
 */

type Row = Record<string, unknown>;
type Coord = number | string | null | undefined;

export interface ActivityRow extends Row { id: number; day_id: number; name: string; address: string | null; lat: string | null; lng: string | null; notes: string | null; is_optional: boolean; is_generic: boolean; maps_url: string | null; order_index: number; time: string | null; version: number }
export interface DayRow extends Row { id: number; destination_id: number; date: string; label: string | null; color_hex: string | null; order_index: number; version: number; order_version: number }
export interface HotelRow extends Row { id: number; destination_id: number; name: string; lat: string | null; lng: string | null; check_in_date: string | null; check_out_date: string | null; url: string | null; version: number }
export interface DestinationRow extends Row { id: number; trip_id: number; city_name: string; country: string; start_date: string | null; end_date: string | null; lat: string | null; lng: string | null; zoom_level: number | null; order_index: number; version: number; created_at: string }
export interface TripRow extends Row { id: number; user_id: number; name: string; description: string | null; start_date: string | null; end_date: string | null; cover_image_url: string | null; cover_version: string | null; countries: string[]; is_public: boolean; public_slug: string; version: number; created_at: string; updated_at: string }
export interface BankPlaceRow extends Row { id: number; version: number; trip_id: number; name: string; lat: string | null; lng: string | null; notes: string | null; maps_url: string | null; created_at: string; destination_id: number | null }
export interface TripDetail extends TripRow {
  destinations: Array<DestinationRow & { hotel: HotelRow | null; days: Array<DayRow & { activities: ActivityRow[] }> }>;
  /** Legs between stops (none by default). */
  transits: Row[];
  /** The place bank, ideas without a day (0039, docs/design/PLACE-BANK.md): left out unless given; GET /trips/:id always sends it. */
  bank?: BankPlaceRow[];
  /** The caller's role on the trip and what it allows: the fakes sign in as the owner. */
  role: string;
  permissions: string[];
}

/** backend/src/db/queries/access.ts ACTIONS: an owner may take every one (GET /trips/:id sends them). */
export const OWNER_PERMISSIONS = ['read', 'edit_content', 'edit_trip', 'share', 'manage_collaborators', 'delete_trip', 'owner_data', 'calendar'] as const;

export const FIXED_TIMESTAMP = '2026-01-01T00:00:00.000Z';
/** A stable public_slug (a UUID, never null: the column has a default). */
export const slugFor = (tripId: number): string => `00000000-0000-4000-8000-${String(tripId).padStart(12, '0')}`;

const wireCoord = (v: Coord): string | null => (v === null || v === undefined ? null : typeof v === 'number' ? coordinate(v) : v);

/** Coordinates in `over` (number | string | null) become wire strings; every other key passes through. */
function withCoords(base: Row, over: Row): Row {
  const merged: Row = { ...base, ...over };
  if ('lat' in merged) merged['lat'] = wireCoord(merged['lat'] as Coord);
  if ('lng' in merged) merged['lng'] = wireCoord(merged['lng'] as Coord);
  return merged;
}

export function activityRow(over: Row = {}): ActivityRow {
  return withCoords(
    { id: 1, day_id: 1, name: 'Activity', address: null, lat: null, lng: null, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null, version: 1 },
    over,
  ) as ActivityRow;
}

export function dayRow(over: Row = {}): DayRow {
  return { id: 1, destination_id: 1, date: '2026-01-01', label: null, color_hex: null, order_index: 0, version: 1, order_version: 1, ...over } as DayRow;
}

export function hotelRow(over: Row = {}): HotelRow {
  return withCoords(
    { id: 1, destination_id: 1, name: 'Hotel', lat: null, lng: null, check_in_date: null, check_out_date: null, url: null, version: 1 },
    over,
  ) as HotelRow;
}

/**
 * A leg between two stops as the owner reads it (GET /trips/:id, `transits`): every column present. `price_minor` and
 * `price_currency` (migration 0030) are null together or set together; collaborators and the public payload do not
 * get them (nor `reference_code`).
 */
/** An idea of the place bank (0039), as GET /trips/:id/bank and the `bank` of GET /trips/:id send it. */
export function bankPlaceRow(over: Row = {}): BankPlaceRow {
  return withCoords(
    { id: 1, version: 1, trip_id: 1, name: 'Idea', lat: null, lng: null, notes: null, maps_url: null, created_at: FIXED_TIMESTAMP, destination_id: null },
    over,
  ) as BankPlaceRow;
}

export function transitRow(over: Row = {}): Row {
  return {
    id: 1, trip_id: 1, from_destination_id: 1, to_destination_id: 2, mode: 'train', carrier: null, number: null,
    from_place: null, to_place: null, depart_at: null, arrive_at: null, reference_code: null, notes: null,
    price_minor: null, price_currency: null, order_index: 0, version: 1, created_at: FIXED_TIMESTAMP, ...over,
  };
}

export function destinationRow(over: Row = {}): DestinationRow {
  return withCoords(
    {
      id: 1, trip_id: 1, city_name: 'Tokyo', country: 'Japan', start_date: null, end_date: null,
      lat: null, lng: null, zoom_level: 12, order_index: 0, version: 1, created_at: FIXED_TIMESTAMP,
    },
    over,
  ) as DestinationRow;
}

export function tripRow(over: Row = {}): TripRow {
  const id = typeof over['id'] === 'number' ? over['id'] : 1;
  return {
    id, user_id: 1, name: 'Test Trip', description: null, start_date: null, end_date: null, cover_image_url: null, cover_version: null, countries: [],
    is_public: false, public_slug: slugFor(id), version: 1, created_at: FIXED_TIMESTAMP, updated_at: FIXED_TIMESTAMP, ...over,
  } as TripRow;
}

/**
 * Rows of GET /trips/:id: the trip row plus the whole tree (each destination has `hotel` (or null)
 * and `days`). The tree is the second argument, or `over.destinations`.
 */
export function tripDetail(over: Row = {}, destinations?: TripDetail['destinations']): TripDetail {
  const { destinations: given, ...rest } = over;
  const { transits, bank, ...row } = rest;
  return {
    role: 'owner',
    permissions: [...OWNER_PERMISSIONS],
    ...tripRow(row),
    destinations: destinations ?? (given as TripDetail['destinations'] | undefined) ?? [],
    transits: (transits as Row[] | undefined) ?? [],
    ...(bank ? { bank: (bank as Row[]).map((b) => bankPlaceRow(b)) } : {}),
  };
}

/** A trip row as GET /trips lists it (no children), whatever a builder attached. */
export function asListRow(trip: unknown): Row {
  const { destinations: _children, transits: _legs, role: _role, permissions: _permissions, ...row } = trip as Row;
  return row;
}

export function meRow(over: Row = {}): Row {
  return {
    id: 1, keycloak_id: 'test-user-id', email: 'test@example.com', name: 'Test User', avatar_url: null, preferences: {},
    email_verified_at: null, created_at: FIXED_TIMESTAMP, updated_at: FIXED_TIMESTAMP, block_all_invitations: false, collab_emails: true, email_verified: true, ...over,
  };
}

/** What the public payload leaves out: the row versions are internal counters (backend WITHOUT_VERSION, WITHOUT_DAY_VERSIONS). */
export function withoutVersions<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutVersions) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (k !== 'version' && k !== 'order_version') out[k] = withoutVersions(v);
    return out as T;
  }
  return value;
}
