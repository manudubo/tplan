/**
 * A demo city as the visitor reads it: its place names and notes in the app's language (P-01, data/demoText.ts).
 *
 * The copy keeps the shape of src/data/itinerary.ts (same days, same order, same indexes), so the list, the markers
 * and the deep links still line up. Each activity keeps its stable key in `key`: that is what the Google Maps table
 * (data/maps.ts) and the `activity=` parameter of a deep link use, whatever the language.
 */
import type { Activity, CityData, Day } from '@/types';
import { ITINERARY } from '@/data/itinerary';
import { demoTextIn } from '@/data/demoText';
import '@/data/demoTextLoad';
import { locale, type Locale } from '@/i18n/locale';

/** The text of a demo name or note in `forLocale`; a string the tables lack is shown as it is (the test forbids it). */
export function demoText(source: string, forLocale: Locale = locale()): string {
  return demoTextIn(source, forLocale);
}

function localizeActivity(activity: Activity, forLocale: Locale): Activity {
  return {
    ...activity,
    key: activity.key ?? activity.name,
    name: demoText(activity.name, forLocale),
    notes: activity.notes === null ? null : demoText(activity.notes, forLocale),
  };
}

function localizeDay(day: Day, forLocale: Locale): Day {
  return { ...day, activities: day.activities.map((a) => localizeActivity(a, forLocale)) };
}

/** The demo city `cityKey` in `forLocale`, or undefined when there is no such city. */
export function demoCity(cityKey: string, forLocale: Locale = locale()): CityData | undefined {
  if (!Object.prototype.hasOwnProperty.call(ITINERARY, cityKey)) return undefined;
  const city = ITINERARY[cityKey]!;
  const days: Record<string, Day> = {};
  for (const [dateKey, day] of Object.entries(city.days)) days[dateKey] = localizeDay(day, forLocale);
  return { ...city, hotel: { ...city.hotel, name: demoText(city.hotel.name, forLocale) }, days };
}

/** The key that data/maps.ts and deep links use for a place: its stable key on the demo, its name elsewhere. */
export function placeKey(activity: Pick<Activity, 'name' | 'key'>): string {
  return activity.key ?? activity.name;
}
