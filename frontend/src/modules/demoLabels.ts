import type { CityData, Itinerary } from '@/types';
import { intlLocale, plural } from '@/i18n';
import { ITINERARY } from '@/data/itinerary';
import { formatIsoDate, parseLocalDate } from './dates';

/**
 * The demo itinerary (src/data/itinerary.ts) is data: places, notes and the ISO keys of its days. The date labels
 * around it are built here with Intl from those keys, in every language (DS-13): English used to show the hand-written
 * `label` and `dates` of the data, so the demo's dates were one more thing to keep in sync by hand. The hand-written
 * text is only the fallback for a key that is not a date.
 */

/** "Sun 22" in English, "Dom 22" in Spanish, from the day's ISO date. */
export function demoDayLabel(dateKey: string, label: string): string {
  const raw = formatIsoDate(dateKey, { weekday: 'short', day: 'numeric' }, intlLocale()).replace(/,/g, '') || label;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** "22 Feb – 1 Mar 2026" in English, "22 feb – 1 mar 2026" in Spanish, from the first and last day. */
export function demoCityDates(data: CityData): string {
  const days = Object.keys(data.days).sort();
  const first = parseLocalDate(days[0]);
  const last = parseLocalDate(days[days.length - 1]);
  if (!first || !last) return data.dates;
  // ICU puts thin spaces around the dash of a range; plain spaces keep the text searchable and comparable, and a range
  // inside one month reads "2–3 Mar", as the demo always has.
  return new Intl.DateTimeFormat(intlLocale(), { day: 'numeric', month: 'short', year: 'numeric' })
    .formatRange(first, last)
    .replace(/[   ]/g, ' ')
    .replace(/(\d) – (\d)/, '$1–$2');
}

/** "22 Feb – 1 Mar" / "2–3 mar": the city's dates without the year, for the landing's city cards. */
export function demoCityCardDates(data: CityData): string {
  const days = Object.keys(data.days).sort();
  const first = parseLocalDate(days[0]);
  const last = parseLocalDate(days[days.length - 1]);
  if (!first || !last) return data.dates;
  return new Intl.DateTimeFormat(intlLocale(), { day: 'numeric', month: 'short' })
    .formatRange(first, last)
    .replace(/[\u2009\u202f\u00a0]/g, ' ')
    .replace(/(\d) – (\d)/, '$1–$2');
}

/** "8–13 Mar 2026 · 6 days": the header line of a city page, from the itinerary (was hand-written per language, UX-13). */
export function demoCityRange(data: CityData): string {
  return `${demoCityDates(data)} · ${plural('common.days', Object.keys(data.days).length)}`;
}

/** Year of the demo trip, from the first day of its itinerary: the one source for the demo's year. */
export function demoTripYear(itinerary: Itinerary = ITINERARY): number | null {
  const first = Object.values(itinerary).flatMap((city) => Object.keys(city.days)).filter((k) => parseLocalDate(k)).sort()[0];
  return first ? Number(first.slice(0, 4)) : null;
}

/** "Japan 2026" / "Japón 2026": the demo trip's name, in the app's language, with the year of its itinerary. */
export function demoTripName(itinerary: Itinerary = ITINERARY): string {
  const year = demoTripYear(itinerary);
  let country = 'Japan';
  try {
    country = new Intl.DisplayNames([intlLocale()], { type: 'region' }).of('JP') ?? country;
  } catch {
    /* no Intl.DisplayNames: the English name */
  }
  return year ? `${country} ${year}` : country;
}

/**
 * Put the demo trip's name into the `{trip}` of the landing's demo texts (`#demo` and what it holds) before the page is
 * translated, so its year comes from the itinerary and its country follows the language, not the "Japan 2026" written
 * in the HTML. Elements without a `trip` value are left alone.
 */
export function applyDemoTripName(root: ParentNode = document, name: string = demoTripName()): void {
  root.querySelectorAll<HTMLElement>('#demo[data-i18n-vars], #demo [data-i18n-vars]').forEach((el) => {
    try {
      const vars = JSON.parse(el.dataset['i18nVars'] ?? '') as Record<string, unknown>;
      if (!vars || typeof vars !== 'object' || !('trip' in vars)) return;
      el.dataset['i18nVars'] = JSON.stringify({ ...vars, trip: name });
    } catch {
      /* malformed vars: i18n ignores them too */
    }
  });
}
