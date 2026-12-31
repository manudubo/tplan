import type { Map, TileLayer, LatLngExpression } from 'leaflet';

export interface Activity {
  /** Stable id of a saved activity (user trips); the demo's activities have none. */
  id?: string;
  name: string;
  /**
   * Demo only (P-01): the place's stable key in src/data/itinerary.ts, set by modules/demoCity.ts when `name` is the
   * text in the app's language. data/maps.ts and the `activity=` deep link use it. User trips have none.
   */
  key?: string;
  coords?: [number, number];
  notes: string | null;
  optional?: string;
  isGeneric?: boolean;
  /** "HH:MM" start time, when the activity has one. */
  time?: string;
  /** Stored "open in Maps" link (http/https only). */
  mapsUrl?: string;
  /** WP-16: who created the place, on a shared trip only. `you` is true when it is the signed-in person. */
  addedBy?: { name: string; you: boolean };
}

export interface Day {
  label: string;
  color: string;
  hasOptions?: boolean;
  activities: Activity[];
}

export interface Hotel {
  name: string;
  coords?: [number, number];
}

export interface CityData {
  name: string;
  center: [number, number];
  zoom: number;
  hotel: Hotel;
  dates: string;
  days: Record<string, Day>;
}

export type Itinerary = Record<string, CityData>;

export interface CityMarker {
  name: string;
  coords: LatLngExpression;
  dates: string;
  color: string;
  link: string;
}

export interface NewsItem {
  title: string;
  link: string;
  pubDate: string;
  source: string;
}

export interface WeatherData {
  current: {
    temperature_2m: number;
    weather_code: number;
  };
  daily: {
    time: string[];
    weather_code: number[];
    temperature_2m_max: number[];
    temperature_2m_min: number[];
  };
}

export interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

export type Theme = 'light' | 'dark';

export interface ThemeConfig {
  tileUrl: string;
  routeColor: string;
}

// ============================================
// API Response Types (mirrors backend schema)
// ============================================

/**
 * A coordinate as the API returns it: Postgres NUMERIC columns serialise as
 * strings ("35.6762000"), and unset coordinates are null. Requests may send
 * numbers. Convert with toCoords() in tripAdapter before handing to Leaflet.
 */
export type ApiCoordinate = number | string | null;

export interface ApiActivity {
  id: string;
  name: string;
  lat: ApiCoordinate;
  lng: ApiCoordinate;
  notes: string | null;
  is_optional: boolean;
  is_generic: boolean;
  maps_url: string | null;
  order_index: number;
  time: string | null;
  /** 0044: the street address as the person typed it (plain text, printed under the name); absent from older answers. */
  address?: string | null;
  /** Bumped by the server on every save of the row; sent back as If-Match so a stale save is refused (COLLAB-02). */
  version?: number;
  /**
   * WP-16, GET /trips/:id only and only on a trip somebody else works on: the display name of whoever created the place
   * (never an e-mail) and whether that is the caller. Absent for places created before the migration, for an author who
   * left the trip, and on the public page.
   */
  added_by_name?: string;
  added_by_you?: boolean;
}

export interface ApiDay {
  id: string;
  date: string;
  label: string | null;
  color_hex: string | null;
  order_index: number;
  activities: ApiActivity[];
  /** Bumped by the server on every save of the row; sent back as If-Match so a stale save is refused (COLLAB-02). */
  version?: number;
  /** The version of the order of its places (SV-04), apart from `version`: sent as If-Match with a reorder. */
  order_version?: number;
}

export interface ApiHotel {
  id: string;
  name: string;
  lat: ApiCoordinate;
  lng: ApiCoordinate;
  check_in_date: string | null;
  check_out_date: string | null;
  url: string | null;
  /** Bumped by the server on every save of the row; sent back as If-Match so a stale save is refused (COLLAB-02). */
  version?: number;
}

export interface ApiDestination {
  id: string;
  trip_id: string;
  city_name: string;
  country: string;
  start_date: string | null;
  end_date: string | null;
  lat: ApiCoordinate;
  lng: ApiCoordinate;
  /** Nullable in the DB (defaults to 12 on insert). */
  zoom_level: number | null;
  order_index: number;
  hotel?: ApiHotel;
  days: ApiDay[];
  /** Bumped by the server on every save of the row; sent back as If-Match so a stale save is refused (COLLAB-02). */
  version?: number;
}

export type ApiTransitMode = 'flight' | 'train' | 'bus' | 'car' | 'ferry' | 'other';

/**
 * A leg between two stops of a trip (migration 0018). Times are wall-clock readings at the place
 * they refer to, no time zone: the API sends them as `YYYY-MM-DD HH:MM:SS`.
 * `reference_code` (booking reference) and the price are the owner's: collaborators and the public share payload never have them.
 */
export interface ApiTransit {
  id: string;
  trip_id: string;
  from_destination_id: string;
  to_destination_id: string;
  mode: ApiTransitMode;
  carrier: string | null;
  number: string | null;
  from_place: string | null;
  to_place: string | null;
  depart_at: string | null;
  arrive_at: string | null;
  reference_code?: string | null;
  notes: string | null;
  /** Optional price of the leg (migration 0030): minor units + ISO 4217 code, both or neither. Owner only, like the budget. */
  price_minor?: number | null;
  price_currency?: string | null;
  order_index: number;
  /** Bumped by the server on every save of the leg; sent back as If-Match (COLLAB-02). */
  version?: number;
}

/** One stop of the route summary that GET /trips returns instead of the nested destinations. */
export interface ApiRouteStop {
  city_name: string;
  lat: ApiCoordinate;
  lng: ApiCoordinate;
  order_index: number;
  start_date: string | null;
  end_date: string | null;
}

/**
 * A trip as the API returns it. GET /trips/:id carries the full `destinations` tree; the list
 * (GET /trips) omits it and sends the summary fields instead. Older backends send neither:
 * every summary field is optional and a missing one reads as "nothing known".
 */
/** An idea of the place bank (bank_places, 0039): a place saved for the trip, not yet on a day. */
export interface ApiBankPlace {
  id: string;
  version?: number;
  name: string;
  lat: string | number | null;
  lng: string | number | null;
  notes: string | null;
  maps_url: string | null;
  /** 0043: the city of the trip the idea is for (a destination id), or null/absent for the whole trip. */
  destination_id?: string | number | null;
  created_at?: string;
}

export interface ApiTrip {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  start_date: string | null;
  end_date: string | null;
  cover_image_url: string | null;
  /**
   * Version of the picture the owner uploaded from a device (migration 0033), null or missing when there is none.
   * The picture itself is fetched on its own (GET /trips/:id/cover?v=<version>); a list never carries its bytes.
   */
  cover_version?: string | null;
  /**
   * ISO 3166-1 alpha-2 codes the owner chose for the trip (migration 0014). Missing on older backends
   * and empty on trips that never chose: readers then fall back to the countries of the destinations.
   */
  countries?: string[];
  is_public: boolean;
  public_slug: string | null;
  /** Bumped by the server on every save of the trip's own facts; sent back as If-Match (SV-04, honoured, not required). */
  version?: number;
  destinations: ApiDestination[];
  /** Legs between stops. Missing on older backends and on the list (GET /trips). */
  transits?: ApiTransit[];
  /**
   * The place bank: ideas of the trip without a day (migration 0039, docs/design/PLACE-BANK.md). GET /trips/:id sends it;
   * missing on older backends, on the list and on the public page.
   */
  bank?: ApiBankPlace[];
  /** List only. */
  destination_count?: number;
  day_count?: number;
  activity_count?: number;
  /** List only: destinations in visiting order. */
  route?: ApiRouteStop[];
  /** COLLAB-01: the caller's role on this trip. Absent on older backends and on public trips: treated as owner. */
  role?: 'owner' | 'editor' | 'viewer';
  /** GET /trips/:id only: what the role allows (the server still enforces). */
  permissions?: Array<'read' | 'edit_content' | 'edit_trip' | 'share' | 'manage_collaborators' | 'delete_trip' | 'owner_data' | 'calendar'>;
  /** Shared trips only: the owner's display name. */
  owner_name?: string;
  /** WP-16, GET /trips/:id only: true when at least one other person is on the trip (absent otherwise). */
  shared_with_others?: boolean;
}

export interface ApiUser {
  id: string;
  keycloak_id: string;
  email: string;
  name: string;
  avatar_url: string | null;
  preferences: Record<string, unknown> | null;
  /** Absent on older backends: treat as verified. */
  email_verified?: boolean;
  /** Derived by GET /users/me: true for a just-registered account. */
  onboarding?: { is_new: boolean };
}

declare global {
  interface Window {
    currentMap: Map | null;
    currentTileLayer: TileLayer | null;
  }
}
