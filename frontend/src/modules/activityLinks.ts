/**
 * Map links of one activity, shared by the trip page's legend and popups (pages/tripDetail.ts) and the in-trip
 * "Today" card (modules/todayNowCard.ts).
 */
import type { Activity } from '@/types';
import { googleMapsPlaceUrl, appleMapsPlaceUrl } from './mapsLink';
import { createDirectionsUrl } from './utils';

/**
 * "View on Maps" target for an activity of a saved trip (BIZ-03): the link saved in the editor, else a Google Maps
 * text search for "name, city" (modules/mapsLink.ts: opens the place, free, no Places API; the coordinates only when
 * the name is unusable). Null when the activity has no location, since the legend and popup offer both links together.
 * Never the demo's per-name table (data/maps.ts): a user's place that shares a demo name is another place (DS-04).
 */
export function resolveActivityMapsUrl(activity: Activity, city?: string): string | null {
  return (
    activity.mapsUrl ??
    (activity.coords
      ? googleMapsPlaceUrl({ name: activity.name, city, lat: activity.coords[0], lng: activity.coords[1] })
      : null)
  );
}

/** What the Today card offers for a place; a null link is simply not shown (a generic "free time" has none). */
export interface PlaceLinks {
  maps: string | null;
  apple: string | null;
  directions: string | null;
}

export function placeLinks(activity: Activity, city: string, apple: boolean): PlaceLinks {
  if (activity.isGeneric) return { maps: null, apple: null, directions: null };
  const [lat, lng] = activity.coords ?? [null, null];
  return {
    maps: resolveActivityMapsUrl(activity, city),
    // Like the Google link, only for a place that has a location (a name alone would search the whole city).
    apple: apple && activity.coords ? appleMapsPlaceUrl({ name: activity.name, city, lat, lng }) : null,
    directions: activity.coords ? createDirectionsUrl(activity.coords) : null,
  };
}
