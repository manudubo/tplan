import type { Itinerary } from '@/types';
import { intlLocale, t } from '@/i18n';
import { ITINERARY } from '@/data/itinerary';
import { formatIsoDate, parseLocalDate } from './dates';
import { demoCityCardDates, demoCityRange, demoTripName } from './demoLabels';

/**
 * The demo trip's dates on the demo pages only (main.ts: the landing and the city pages), from the itinerary (UX-13 and
 * the rest of DS-13). Kept apart from demoLabels.ts, which every page reaches through the search, so its texts (area
 * `site`) are only needed where these run.
 */

/** First and last day (ISO) of the whole demo trip. */
export function demoTripSpan(itinerary: Itinerary = ITINERARY): { start: string; end: string } | null {
  const days = Object.values(itinerary).flatMap((city) => Object.keys(city.days)).filter((k) => parseLocalDate(k)).sort();
  return days.length ? { start: days[0]!, end: days[days.length - 1]! } : null;
}

/**
 * Fill the demo's date texts from the itinerary: `[data-demo-range="kyoto"]` (a city page's header line) and
 * `[data-demo-card="kyoto"]` (a city card of the landing). The HTML keeps the English text as the no-script fallback;
 * demo-dates-ux13.test.ts checks that it equals what this writes in English, so nothing changes when the script runs.
 */
export function applyDemoDates(root: ParentNode = document, itinerary: Itinerary = ITINERARY): void {
  root.querySelectorAll<HTMLElement>('[data-demo-range]').forEach((el) => {
    const data = itinerary[el.dataset['demoRange'] ?? ''];
    if (data) el.textContent = demoCityRange(data);
  });
  root.querySelectorAll<HTMLElement>('[data-demo-card]').forEach((el) => {
    const data = itinerary[el.dataset['demoCard'] ?? ''];
    if (data) el.textContent = demoCityCardDates(data);
  });
}

/**
 * A demo city page's title, "Kyoto – Japan 2026" / "Kyoto – Japón 2026": the page's own h1 and the demo trip's name, so
 * the year is the itinerary's and the country follows the language. The static <title> is the English fallback.
 */
export function applyDemoPageTitle(doc: Document = document): void {
  const city = doc.querySelector('.city-page h1')?.textContent?.trim();
  if (!city || !doc.querySelector('[data-demo-range]')) return;
  doc.title = t('demoTrip.pageTitle', { city, trip: demoTripName() });
}

/**
 * UX-13: the landing counted down to a 2027 start written in its markup while the demo's days are in 2026. The countdown now
 * targets the itinerary's first day; once that day has come there is nothing to count, so the block says, in words, when
 * the trip ran (or that it is under way) instead of hiding silently or counting to a date the plan does not have.
 * Returns the start date the countdown should use.
 */
export function applyDemoTripWhen(now: number = Date.now(), doc: Document = document, itinerary: Itinerary = ITINERARY): string | null {
  const span = demoTripSpan(itinerary);
  const line = doc.getElementById('demo-trip-when');
  const start = span ? parseLocalDate(span.start) : null;
  const end = span ? parseLocalDate(span.end) : null;
  if (!span || !start || !end || !line) return span?.start ?? null;
  if (now < start.getTime()) {
    line.hidden = true;
    return span.start;
  }
  const sameYear = start.getFullYear() === end.getFullYear();
  const from = formatIsoDate(span.start, sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' }, intlLocale());
  const to = formatIsoDate(span.end, { day: 'numeric', month: 'long', year: 'numeric' }, intlLocale());
  const endOfLastDay = new Date(end);
  endOfLastDay.setDate(end.getDate() + 1);
  line.textContent = t(now < endOfLastDay.getTime() ? 'demoTrip.underway' : 'demoTrip.past', { from, to });
  line.hidden = false;
  return span.start;
}
