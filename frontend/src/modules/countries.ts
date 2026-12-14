/**
 * Trip countries: searching the ISO list, resolving the free-text country of a destination
 * ("Japón", "USA", "Japan") to a code, and deciding which countries a trip is scoped to.
 * Pure: no DOM, no network (tests/countries.test.ts).
 */

import { formatList, intlLocale, locale, t } from '@/i18n';
import { COUNTRIES, countryName, isCountryCode, type Country } from '@/data/countries';

/** Same cap as the API (backend/src/validation/schemas.ts, MAX_TRIP_COUNTRIES). */
export const MAX_TRIP_COUNTRIES = 30;

/** Lower case, no accents, letters and digits only, single spaces. */
function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Names people and geocoders use that the ISO short name does not. */
const ALIASES: Record<string, string> = {
  'usa': 'US', 'us': 'US', 'u s a': 'US', 'u s': 'US', 'united states of america': 'US', 'america': 'US',
  'uk': 'GB', 'u k': 'GB', 'great britain': 'GB', 'britain': 'GB', 'england': 'GB', 'scotland': 'GB', 'wales': 'GB',
  'northern ireland': 'GB', 'czech republic': 'CZ', 'turkey': 'TR', 'korea': 'KR', 'republic of korea': 'KR',
  'russian federation': 'RU', 'viet nam': 'VN', 'ivory coast': 'CI', 'burma': 'MM', 'swaziland': 'SZ',
  'macedonia': 'MK', 'holland': 'NL', 'the netherlands': 'NL', 'cape verde': 'CV', 'east timor': 'TL',
  'uae': 'AE', 'emirates': 'AE', 'hong kong sar': 'HK', 'vatican': 'VA', 'vatican city': 'VA',
  'democratic republic of the congo': 'CD', 'dr congo': 'CD', 'republic of the congo': 'CG',
  'myanmar burma': 'MM', 'palestinian territories': 'PS',
};

/** Languages whose country names are indexed besides English (the geocoder answers es,en). */
const NAME_LOCALES = ['es', 'fr', 'de', 'it', 'pt'];

let nameIndex: Map<string, string> | null = null;
let namesByCode: Map<string, string[]> | null = null;

function buildIndex(): void {
  const index = new Map<string, string>();
  const byCode = new Map<string, string[]>();
  const add = (code: string, name: string): void => {
    const key = fold(name);
    if (!key) return;
    if (!index.has(key)) index.set(key, code);
    const list = byCode.get(code) ?? [];
    if (!list.includes(key)) list.push(key);
    byCode.set(code, list);
  };
  for (const c of COUNTRIES) add(c.code, c.name);
  try {
    for (const locale of ['en', ...NAME_LOCALES]) {
      const names = new Intl.DisplayNames([locale], { type: 'region' });
      for (const c of COUNTRIES) {
        const n = names.of(c.code);
        if (n && n !== c.code) add(c.code, n);
      }
    }
  } catch {
    /* no Intl.DisplayNames: the English list and the aliases still work */
  }
  for (const [alias, code] of Object.entries(ALIASES)) add(code, alias);
  nameIndex = index;
  namesByCode = byCode;
}

/** ISO code for a country written as a name in English, Spanish, French, German, Italian or Portuguese; null if unknown. */
export function codeForCountryName(name: string): string | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (isCountryCode(trimmed)) return trimmed;
  const key = fold(trimmed);
  if (!key) return null;
  if (!nameIndex) buildIndex();
  return nameIndex!.get(key) ?? null;
}

/**
 * Countries matching `query` for the picker: exact code first, then names starting with the text,
 * then names with a word starting with it, then names containing it. `exclude` (already chosen codes)
 * is left out. Empty text lists nothing.
 */
export function searchCountries(query: string, exclude: readonly string[] = [], limit = 8): Country[] {
  const q = fold(query);
  if (!q) return [];
  if (!namesByCode) buildIndex();
  const skip = new Set(exclude);
  const scored: Array<{ c: Country; score: number }> = [];
  for (const c of COUNTRIES) {
    if (skip.has(c.code)) continue;
    const names = namesByCode!.get(c.code) ?? [fold(c.name)];
    let score = -1;
    if (c.code.toLowerCase() === q) score = 0;
    for (const n of names) {
      if (n === q) score = score < 0 ? 1 : Math.min(score, 1);
      else if (n.startsWith(q)) score = score < 0 ? 2 : Math.min(score, 2);
      else if (n.split(' ').some((w) => w.startsWith(q))) score = score < 0 ? 3 : Math.min(score, 3);
      else if (q.length >= 3 && n.includes(q)) score = score < 0 ? 4 : Math.min(score, 4);
    }
    if (score >= 0) scored.push({ c, score });
  }
  // Ties in the order of the names the picker shows, in the app's language: "Türkiye" or "Chequia" where a Spanish
  // reader looks for them, not where the English list puts them (DS-13).
  const collator = new Intl.Collator(intlLocale());
  const shown = new Map(scored.map((s) => [s.c.code, displayCountryName(s.c.code)]));
  scored.sort((a, b) => a.score - b.score || collator.compare(shown.get(a.c.code)!, shown.get(b.c.code)!));
  return scored.slice(0, limit).map((s) => s.c);
}

/** Codes of the countries named by a trip's destinations (first appearance order, no duplicates, unknown names skipped). */
export function derivedCountryCodes(destinations: ReadonlyArray<{ country?: string | null }>): string[] {
  const out: string[] = [];
  for (const d of destinations) {
    const code = d.country ? codeForCountryName(d.country) : null;
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

export interface TripCountryScope {
  codes: string[];
  /** Where the codes come from: the owner's choice, the stops, or nothing known. */
  source: 'chosen' | 'derived' | 'none';
}

/**
 * The countries a trip is scoped to: the ones the owner chose; when none were chosen (every trip created
 * before the picker existed) the countries of its destinations; otherwise nothing, and searches are not
 * restricted. Stored codes that are not valid are dropped rather than sent to the geocoder.
 */
export function tripCountryCodes(trip: {
  countries?: readonly string[] | null;
  destinations: ReadonlyArray<{ country?: string | null }>;
}): TripCountryScope {
  const chosen = [...new Set((trip.countries ?? []).map((c) => String(c).toUpperCase()).filter(isCountryCode))];
  if (chosen.length > 0) return { codes: chosen, source: 'chosen' };
  const derived = derivedCountryCodes(trip.destinations);
  return derived.length > 0 ? { codes: derived, source: 'derived' } : { codes: [], source: 'none' };
}

/** A country's name for display: the English list in English, the Spanish name (Intl) in Spanish. */
export function displayCountryName(code: string): string {
  if (locale() !== 'es') return countryName(code);
  try {
    const name = new Intl.DisplayNames([intlLocale()], { type: 'region' }).of(code);
    if (name && name !== code) return name;
  } catch {
    /* no Intl.DisplayNames: the English name is better than none */
  }
  return countryName(code);
}

/**
 * A country as a destination stores it (free text: "Japan", "Japón", "JP") shown in the app's language: the name of
 * its ISO code when it is recognised, else as written. The stored text stays as it is; only the display follows the
 * language, so a Spanish page no longer says "País: Japan" next to a picker that says "Japón" (UX-09).
 */
export function displayWrittenCountry(written: string | null | undefined): string {
  const name = (written ?? '').trim();
  if (!name) return '';
  const code = codeForCountryName(name);
  return code ? displayCountryName(code) : name;
}

/** "Spain", "Spain and Portugal", "Spain, Portugal and France", "Spain, Portugal, France and 2 more". */
export function describeCountries(codes: readonly string[]): string {
  const names = codes.map(displayCountryName);
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return formatList(names);
  return t('countries.more', { list: names.slice(0, 3).join(', '), n: names.length - 3 });
}

/**
 * Country names to show for a trip (trip page header): the ones the owner chose, else the distinct countries
 * written on its destinations, in the app's language when recognised (as written otherwise). Empty when neither
 * exists.
 */
export function tripCountryLabels(trip: {
  countries?: readonly string[] | null;
  destinations: ReadonlyArray<{ country?: string | null }>;
}): string[] {
  const chosen = tripCountryCodes({ countries: trip.countries, destinations: [] });
  if (chosen.source === 'chosen') return chosen.codes.map(displayCountryName);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of trip.destinations) {
    const name = displayWrittenCountry(d.country);
    if (name && !seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); out.push(name); }
  }
  return out;
}
