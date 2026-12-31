/**
 * The shape of a trip drafted by the AI planner (body of POST /api/trips/import). Kept apart from modules/ai/draft.ts so
 * the API client can name the type without pulling the planner's checks into every page.
 */

export interface DraftActivity {
  name: string;
  time: string | null;
  notes: string | null;
  is_optional: boolean;
  lat: number | null;
  lng: number | null;
  /** 0044: the street address, plain text (optional in the draft: the planner and older copies leave it out). */
  address?: string | null;
}

export interface DraftDay {
  date: string;
  label: string | null;
  activities: DraftActivity[];
}

export interface DraftHotel {
  name: string;
  lat: number | null;
  lng: number | null;
  /** Not drafted by the planner; "Duplicate" (WP-16) carries them from the original (the server accepts both). */
  check_in_date?: string | null;
  check_out_date?: string | null;
}

export interface DraftDestination {
  city_name: string;
  country: string;
  start_date: string | null;
  end_date: string | null;
  lat: number | null;
  lng: number | null;
  hotel: DraftHotel | null;
  days: DraftDay[];
  /** Not drafted by the planner; "Duplicate" (WP-16) keeps the zoom of the original. */
  zoom_level?: number | null;
}

/** Body of POST /api/trips/import. */
export interface TripDraft {
  name: string;
  description: string | null;
  start_date: string | null;
  end_date: string | null;
  countries: string[];
  destinations: DraftDestination[];
}
