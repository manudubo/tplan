/**
 * Pure model helpers for the trip editor: types with client-side keys, place
 * parsing, date/day chips, ordering, validation and the numbered route stops.
 * No DOM, no network — everything here is unit-tested (tests/trip-edit-model.test.ts).
 */

import type { ApiActivity, ApiBankPlace, ApiDay, ApiDestination, ApiHotel, ApiTransit, ApiTransitMode, ApiTrip } from '@/types';
import { isTransitMode, sortTransits, toLocalInput } from '@/modules/transits';
import { addDays, daysBetween, isIsoDate } from '@/modules/dates';
import { safeHttpUrl, toCoords } from '@/modules/tripAdapter';
import { sortDestinationsChronologically } from '@/modules/destinationOrder';
import { formatDay, plural, t } from '@/i18n';
import { fieldErrorsFromIssues, type ServerIssue } from '@/modules/serverIssues';

// One ordering for the editor and the viewers: modules/destinationOrder.ts.
export { isUndatedDestination, sortDestinationsChronologically, findDestinationOverlap, isStorableDate } from '@/modules/destinationOrder';
import { findDestinationOverlap, isStorableDate } from '@/modules/destinationOrder';
import { placeKind, type PlaceKind } from '@/modules/placeKind';

// ---------------------------------------------------------------------------
// Editor entity types
//
// Server ids are numbers at runtime but typed string; the editor stringifies
// them all and keeps a client-only `_key` that never changes, so the DOM can be
// reconciled by key even when a temporary id is replaced by the server's.
// ---------------------------------------------------------------------------

export type EActivity = ApiActivity & { _key: string };
export type EDay = Omit<ApiDay, 'activities'> & { _key: string; activities: EActivity[] };
export type EHotel = ApiHotel & { _key: string };
export type EDest = Omit<ApiDestination, 'days' | 'hotel'> & { _key: string; days: EDay[]; hotel?: EHotel | null };
/**
 * A leg between two stops. The stops are held by their client `_key` (a stop's server id changes
 * when its create call answers), text fields are '' when empty and times are `YYYY-MM-DDTHH:MM`
 * or '' (what the inputs hold).
 */
export type ETransit = Omit<ApiTransit, 'trip_id' | 'from_destination_id' | 'to_destination_id' | 'mode' | 'depart_at' | 'arrive_at' | 'carrier' | 'number' | 'from_place' | 'to_place' | 'reference_code' | 'notes' | 'price_minor' | 'price_currency'> & {
  _key: string;
  from_key: string;
  to_key: string;
  mode: ApiTransitMode;
  carrier: string;
  number: string;
  from_place: string;
  to_place: string;
  depart_at: string;
  arrive_at: string;
  reference_code: string;
  notes: string;
  /**
   * The owner's private price. `price_minor` and `price_currency` ('' when none) are what the server stored; `price_amount` is the
   * text typed in the price box (null until something is typed, then the box shows the stored amount). Once it is set it wins:
   * `price_minor` is not kept in step, so only TransitEditor.amountOf reads either.
   */
  price_minor: number | null;
  price_currency: string;
  price_amount: string | null;
};
/**
 * An idea of the place bank (0039, docs/design/PLACE-BANK.md): a place of the trip without a day. `_dest` (0043) is the
 * client key of the city it is for, null or absent for the whole trip (shown in every city); the server's
 * `destination_id` is worked out from it when a call is sent (a city added on this device has no id yet).
 */
export type EBankPlace = ApiBankPlace & { _key: string; _dest?: string | null };
export type ETrip = Omit<ApiTrip, 'destinations' | 'transits' | 'bank'> & { destinations: EDest[]; transits: ETransit[]; bank: EBankPlace[] };

/**
 * Remember the version the server answered with, so the next save of the same row says what it saw (If-Match) and a
 * person's own consecutive saves never conflict with themselves. A fake or an older backend that sends none leaves it unset.
 */
/** The version argument of a save, or nothing at all when the row has none (a fake, an older backend, a row just created). */
export function versionArg(row: { version?: number }): [] | [number] {
  return row.version === undefined ? [] : [row.version];
}

export function keepVersion(
  row: { version?: number; order_version?: number },
  answer: { version?: number; order_version?: number } | null | undefined,
): void {
  if (typeof answer?.version === 'number') row.version = answer.version;
  // A day also carries the version of the order of its places (SV-04), answered by its create and its saves.
  if (typeof answer?.order_version === 'number') row.order_version = answer.order_version;
}

let keyCounter = 0;
/** A client-only, never reused key. */
export function newKey(prefix = 'k'): string {
  keyCounter += 1;
  return `${prefix}${keyCounter}`;
}

/** Temporary ids (rows created locally, not yet confirmed by the API). */
export const TEMP_PREFIX = 'tmp-';
export function isTempId(id: string): boolean {
  return id.startsWith(TEMP_PREFIX);
}
let tempCounter = 0;
export function newTempId(): string {
  tempCounter += 1;
  return `${TEMP_PREFIX}${tempCounter}`;
}

const str = (v: unknown): string => String(v);

export function normalizeActivity(a: ApiActivity): EActivity {
  return { ...a, id: str(a.id), _key: newKey('a') };
}

export function normalizeDay(d: ApiDay): EDay {
  return { ...d, id: str(d.id), _key: newKey('d'), activities: (d.activities ?? []).map(normalizeActivity) };
}

export function normalizeDestination(d: ApiDestination): EDest {
  return {
    ...d,
    id: str(d.id),
    trip_id: str(d.trip_id),
    _key: newKey('c'),
    days: (d.days ?? []).map(normalizeDay),
    hotel: d.hotel ? { ...d.hotel, id: str(d.hotel.id), _key: newKey('h') } : null,
  };
}

/**
 * The legs of a trip as the editor holds them: stops by key (a leg whose stop is not in the trip
 * is dropped), a mode the editor does not know reads as 'other', empty text as ''.
 */
export function normalizeTransits(legs: readonly ApiTransit[] | undefined, destinations: readonly EDest[]): ETransit[] {
  const keyOf = new Map(destinations.map((d) => [d.id, d._key]));
  const out: ETransit[] = [];
  for (const t of sortTransits(legs ?? [])) {
    const from = keyOf.get(str(t.from_destination_id));
    const to = keyOf.get(str(t.to_destination_id));
    if (!from || !to) continue;
    out.push({
      id: str(t.id),
      _key: newKey('t'),
      from_key: from,
      to_key: to,
      mode: isTransitMode(t.mode) ? t.mode : 'other',
      carrier: t.carrier ?? '',
      number: t.number ?? '',
      from_place: t.from_place ?? '',
      to_place: t.to_place ?? '',
      depart_at: toLocalInput(t.depart_at),
      arrive_at: toLocalInput(t.arrive_at),
      reference_code: t.reference_code ?? '',
      notes: t.notes ?? '',
      price_minor: typeof t.price_minor === 'number' && t.price_currency ? t.price_minor : null,
      price_currency: typeof t.price_minor === 'number' && t.price_currency ? t.price_currency : '',
      price_amount: null,
      order_index: t.order_index,
      ...(typeof t.version === 'number' ? { version: t.version } : {}),
    });
  }
  return out;
}

/** Stringify ids, attach client keys, order everything the way the views do. */
export function normalizeTrip(t: ApiTrip): ETrip {
  // Chronological, not by order_index: a trip saved in another order must still list, number and
  // tab its stops by date (the store renumbers order_index to match and saves the difference).
  const destinations = sortDestinationsChronologically((t.destinations ?? []).map(normalizeDestination));
  for (const d of destinations) {
    d.days.sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.order_index - b.order_index);
    for (const day of d.days) day.activities.sort((a, b) => a.order_index - b.order_index);
  }
  return {
    ...t,
    id: str(t.id),
    user_id: str(t.user_id),
    countries: [...(t.countries ?? [])],
    destinations,
    transits: normalizeTransits(t.transits, destinations),
    // Oldest idea first, as the server orders them; an older backend sends none.
    bank: (t.bank ?? []).map((b) => ({
      ...b, id: str(b.id), _key: newKey('b'),
      _dest: b.destination_id === null || b.destination_id === undefined ? null : destinations.find((d) => d.id === str(b.destination_id))?._key ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Places (geocoder results)
// ---------------------------------------------------------------------------

export interface Place {
  name: string;
  country: string;
  lat: number;
  lng: number;
  /** Full label as the geocoder returned it. */
  label: string;
  /** What it is (station, temple…), when the geocoder said and it is a kind the list names. */
  kind?: PlaceKind;
}

export interface GeocoderHit {
  lat: string;
  lon: string;
  display_name: string;
  /** OSM main tag key: `category` from our proxy (jsonv2), `class` from Nominatim's plain json in the demo build. */
  category?: string;
  class?: string;
  type?: string;
}

/**
 * "Kyoto, Kyoto Prefecture, Japan" -> { name: "Kyoto", country: "Japan" }.
 * Nominatim puts the most specific part first and the country last; a single
 * part has no country. Everything is trimmed and length-capped to the API's
 * limits (255 / 100).
 */
export function parsePlaceLabel(label: string): { name: string; country: string } {
  const parts = label.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return { name: '', country: '' };
  const name = parts[0]!.slice(0, 255);
  const country = parts.length > 1 ? parts[parts.length - 1]!.slice(0, 100) : '';
  return { name, country };
}

/** A geocoder hit as a Place, or null when its coordinates are unusable. */
export function hitToPlace(hit: GeocoderHit): Place | null {
  const coords = toCoords(hit.lat, hit.lon);
  if (!coords) return null;
  const { name, country } = parsePlaceLabel(hit.display_name);
  if (!name) return null;
  const kind = placeKind(hit.category ?? hit.class, hit.type);
  return { name, country, lat: coords[0], lng: coords[1], label: hit.display_name, ...(kind ? { kind } : {}) };
}

/** Round to 6 decimals (≈ 0.1 m): what the API stores is plenty and URLs stay short. */
export function roundCoord(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Google Maps "search this point" link — the one-click `maps_url` for an activity. */
export function googleMapsPointUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps/search/?api=1&query=${roundCoord(lat)}%2C${roundCoord(lng)}`;
}

/**
 * A readable name for a pasted Google Maps link: the `/maps/place/<Name>/…`
 * segment when there is one ("Kinkaku-ji"), otherwise a neutral fallback.
 */
export function placeNameFromMapsUrl(url: string, fallback = pinnedPlaceName()): string {
  const m = /\/maps\/place\/([^/@?]+)/.exec(url);
  if (!m) return fallback;
  try {
    const name = decodeURIComponent(m[1]!.replace(/\+/g, ' ')).trim().slice(0, LIMITS.activityName);
    return name || fallback;
  } catch {
    return fallback;
  }
}

/** Country for a hit that has none: the one used most by the trip's destinations. */
export function dominantCountry(destinations: Array<{ country: string }>): string {
  const counts = new Map<string, number>();
  for (const d of destinations) if (d.country) counts.set(d.country, (counts.get(d.country) ?? 0) + 1);
  let best = '';
  let bestN = 0;
  for (const [c, n] of counts) if (n > bestN) { best = c; bestN = n; }
  return best;
}

// ---------------------------------------------------------------------------
// Dates and day chips
// ---------------------------------------------------------------------------

/** Day chips never expand past this many dates (a typo'd year must not render thousands). */
export const MAX_CHIP_DAYS = 90;

/** Marker palette shared with the demo; one colour per day, cycling. */
export const DAY_COLORS = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#5ac8fa', '#007aff', '#af52de', '#ff2d55'];
/** Accessible names of the palette, in the same order (the day-colour picker). */
const DAY_COLOR_KEYS = ['editor.color.red', 'editor.color.orange', 'editor.color.yellow', 'editor.color.green', 'editor.color.skyblue', 'editor.color.blue', 'editor.color.purple', 'editor.color.pink'] as const;
export const dayColorName = (index: number): string => t(DAY_COLOR_KEYS[((index % DAY_COLOR_KEYS.length) + DAY_COLOR_KEYS.length) % DAY_COLOR_KEYS.length]!);
/** The name of the placeholder a dropped pin gets (and the fallback of a pasted link), in the active language. */
export const pinnedPlaceName = (): string => t('editor.place.pinned');
export function dayColor(index: number): string {
  return DAY_COLORS[((index % DAY_COLORS.length) + DAY_COLORS.length) % DAY_COLORS.length]!;
}

/** "Sun 22 Feb" for chips; '' for an invalid date. */
export function chipLabel(iso: string): string {
  const wd = formatDay(iso, { weekday: 'short' });
  const d = formatDay(iso, { day: 'numeric' });
  const m = formatDay(iso, { month: 'short' });
  return wd && d ? `${wd} ${d} ${m}` : iso;
}

export interface DayChip {
  /** ISO date, or '' for a day without a date. */
  date: string;
  /** Position in the city (1-based) — "Day 3". */
  number: number;
  label: string;
  color: string;
  dayId: string | null;
  activityCount: number;
  /** The date lies outside the destination's own range. */
  outOfRange: boolean;
}

/**
 * The day chips of a destination: every date of its range (existing day rows
 * or still-virtual ones that are created on first use) plus any stored day
 * outside the range, in calendar order. Capped at MAX_CHIP_DAYS range dates.
 * Colours follow the chip position, like the demo's one-colour-per-day.
 */
export function dayChips(dest: Pick<EDest, 'start_date' | 'end_date' | 'days'>): DayChip[] {
  const byDate = new Map<string, EDay>();
  for (const day of dest.days) if (!byDate.has(day.date)) byDate.set(day.date, day);

  let range: string[] = [];
  if (dest.start_date && dest.end_date && isIsoDate(dest.start_date) && isIsoDate(dest.end_date)) {
    const span = daysBetween(dest.start_date, dest.end_date);
    if (span !== null && span >= 0) {
      const n = Math.min(span + 1, MAX_CHIP_DAYS);
      range = Array.from({ length: n }, (_, i) => addDays(dest.start_date!, i)!);
    }
  } else if (dest.start_date && isIsoDate(dest.start_date)) {
    range = [dest.start_date];
  }
  const inRange = new Set(range);
  const dates = [...new Set([...range, ...byDate.keys()])].filter((d) => d !== '');
  dates.sort();

  const chips = dates.map<DayChip>((date, i) => {
    const day = byDate.get(date) ?? null;
    return {
      date,
      number: i + 1,
      label: day?.label?.trim() || chipLabel(date),
      color: day?.color_hex || dayColor(i),
      dayId: day?.id ?? null,
      activityCount: day?.activities.length ?? 0,
      outOfRange: !inRange.has(date),
    };
  });
  return chips;
}

/** The day a stop ends (its start when it has no end, or an end before its start); null when undated. ISO strings only. */
function stopLastDay(d: Pick<EDest, 'start_date' | 'end_date'>): string | null {
  const start = d.start_date && isIsoDate(d.start_date) ? d.start_date : null;
  const end = d.end_date && isIsoDate(d.end_date) ? d.end_date : null;
  if (start && end) return end > start ? end : start;
  return start ?? end;
}

/** The latest day any stop ends, whatever the order of the list; null when none has a date. */
export function latestDestinationEnd(existing: ReadonlyArray<Pick<EDest, 'start_date' | 'end_date'>>): string | null {
  let latest: string | null = null;
  for (const e of existing) {
    const day = stopLastDay(e);
    if (day && (latest === null || day > latest)) latest = day;
  }
  return latest;
}

/**
 * Dates for a destination added after the existing ones: starts the day the latest-ending stop
 * ends (you check out and move on the same day, the one day two cities may share) and lasts
 * `nights`. Stays inside the trip: never before its start, never past its end (a trip that is
 * already full collapses to its last day, which the form then flags as an overlap). Null parts
 * when neither the stops nor the trip give a start.
 */
export function suggestDestinationDates(
  trip: Pick<ETrip, 'start_date' | 'end_date'>,
  existing: ReadonlyArray<Pick<EDest, 'start_date' | 'end_date'>>,
  nights = 2,
): { start_date: string | null; end_date: string | null } {
  const tripStart = trip.start_date && isIsoDate(trip.start_date) ? trip.start_date : null;
  const tripEnd = trip.end_date && isIsoDate(trip.end_date) ? trip.end_date : null;
  let start = latestDestinationEnd(existing) ?? tripStart;
  if (!start) return { start_date: null, end_date: null };
  if (tripStart && start < tripStart) start = tripStart;
  if (tripEnd && start > tripEnd && (!tripStart || tripEnd >= tripStart)) start = tripEnd;
  let end = addDays(start, nights) ?? start;
  if (tripEnd && end > tripEnd) end = tripEnd >= start ? tripEnd : start;
  return { start_date: start, end_date: end };
}

/**
 * Field messages for the dates typed into the "add a destination" sub-form, checked before anything
 * is added so the API's overlap and trip-bounds refusals never turn up later as a failed save.
 * Empty object = valid. `siblings` is every stop already on the trip.
 */
export function validateNewDestinationDates(
  start: string,
  end: string,
  trip: Pick<ETrip, 'start_date' | 'end_date'>,
  siblings: ReadonlyArray<Pick<EDest, 'city_name' | 'start_date' | 'end_date'>>,
): FieldErrors<'start_date' | 'end_date'> {
  const errors: FieldErrors<'start_date' | 'end_date'> = {};
  if (!start) errors.start_date = t('editor.v.arrivalRequired');
  else if (!isStorableDate(start)) errors.start_date = t('editor.v.arrivalInvalid');
  if (end && !isStorableDate(end)) errors.end_date = t('editor.v.departureInvalid');
  if (errors.start_date || errors.end_date) return errors;
  if (end && end < start) { errors.end_date = t('editor.v.departureBeforeArrival'); return errors; }
  if (trip.start_date && start < trip.start_date) errors.start_date = t('editor.v.arrivalBeforeTrip', { date: shortRange(trip.start_date, null) });
  else if (trip.end_date && start > trip.end_date) errors.start_date = t('editor.v.arrivalAfterTrip', { date: shortRange(trip.end_date, null) });
  if (end && trip.end_date && end > trip.end_date) errors.end_date = t('editor.v.departureAfterTrip', { date: shortRange(trip.end_date, null) });
  if (errors.start_date || errors.end_date) return errors;
  const clash = findDestinationOverlap(start, end || null, siblings);
  if (clash) {
    errors.end_date = t('editor.v.overlap', { city: clash.city_name, range: shortRange(clash.start_date, clash.end_date) });
  }
  return errors;
}

/** "22 Feb – 1 Mar" (no year), "22 Feb", or '' — the demo's short date range. */
export function shortRange(start: string | null, end: string | null): string {
  const f = (iso: string): string => formatDay(iso, { day: 'numeric', month: 'short' });
  if (start && end && start !== end) return `${f(start)} – ${f(end)}`;
  const one = start ?? end;
  return one ? f(one) : '';
}

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

/** order_index for a new row appended to `items`. */
export function nextOrderIndex(items: Array<{ order_index: number }>): number {
  return items.reduce((max, i) => Math.max(max, i.order_index), -1) + 1;
}

/** A copy of `items` with element `from` moved to `to` (both clamped); same array when nothing moves. */
export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from < 0 || from >= items.length) return items;
  const target = Math.max(0, Math.min(items.length - 1, to));
  if (target === from) return items;
  const copy = items.slice();
  const [moved] = copy.splice(from, 1);
  copy.splice(target, 0, moved!);
  return copy;
}

/** Re-number order_index 0..n-1 following array order (returns copies). */
export function renumber<T extends { order_index: number }>(items: T[]): T[] {
  return items.map((it, i) => (it.order_index === i ? it : { ...it, order_index: i }));
}

// ---------------------------------------------------------------------------
// Validation (client-side mirror of backend/src/validation/schemas.ts)
// ---------------------------------------------------------------------------

export const LIMITS = { tripName: 255, city: 255, country: 100, activityName: 255, hotelName: 255 } as const;
/** SV-03 / BE-02: the server's TEXT_LIMITS (backend/src/validation/schemas.ts), in UTF-16 units like zod. */
export const TEXT_LIMITS = { description: 5000, notes: 5000, url: 2048, address: 500 } as const;

export type FieldErrors<K extends string> = Partial<Record<K, string>>;

const yearMessage = (): string => t('validation.year');

/** Plain-language problem with a date value, or null when it can be stored. */
function dateProblem(value: string, which: 'start' | 'end'): string | null {
  if (isStorableDate(value)) return null;
  // A mobile date picker lets the year run past four digits ("20260-10-13").
  if (/^[+-]?\d{5,}-/.test(value) || value.startsWith('0000-')) return yearMessage();
  return t(which === 'start' ? 'validation.startInvalid' : 'validation.endInvalid');
}

export function validateTripFields(f: { name: string; start_date: string | null; end_date: string | null }): FieldErrors<'name' | 'start_date' | 'end_date'> {
  const errors: FieldErrors<'name' | 'start_date' | 'end_date'> = {};
  const name = f.name.trim();
  if (!name) errors.name = t('validation.nameRequired');
  else if (name.includes('\u0000')) errors.name = t('validation.nameNul');
  else if (name.length > LIMITS.tripName) errors.name = t('validation.nameTooLong', { max: LIMITS.tripName });
  if (f.start_date) { const m = dateProblem(f.start_date, 'start'); if (m) errors.start_date = m; }
  if (f.end_date) { const m = dateProblem(f.end_date, 'end'); if (m) errors.end_date = m; }
  if (!errors.start_date && !errors.end_date && f.start_date && f.end_date && f.start_date > f.end_date) {
    errors.end_date = t('validation.endBeforeStart');
  }
  return errors;
}

export type TripFormField = 'name' | 'description' | 'start_date' | 'end_date' | 'cover';

/** The create form as typed: every value is a raw string from an input. */
export interface TripFormInput { name: string; description: string; start_date: string; end_date: string; cover: string }

/** The body POST /api/trips gets for a valid form. */
export interface TripPayload {
  name: string;
  description: string | null;
  start_date: string | null;
  end_date: string | null;
  cover_image_url: string | null;
}

/**
 * The one client-side check for creating a trip (dashboard modal and guided editor), the mirror of
 * CreateTripSchema. NUL is stripped and text trimmed first, exactly as the payload is built, so
 * what is validated is what is sent. contracts/trip-field-corpus.json holds both sides to it.
 */
export function validateTripForm(i: TripFormInput): { errors: FieldErrors<TripFormField>; payload: TripPayload } {
  const payload: TripPayload = {
    name: cleanText(i.name).trim(),
    description: cleanText(i.description).trim() || null,
    start_date: i.start_date || null,
    end_date: i.end_date || null,
    cover_image_url: cleanText(i.cover).trim() || null,
  };
  const errors: FieldErrors<TripFormField> = validateTripFields(payload);
  if (payload.description && payload.description.length > TEXT_LIMITS.description) {
    errors.description = t('editor.v.maxChars', { max: TEXT_LIMITS.description });
  }
  if (payload.cover_image_url) {
    const m = payload.cover_image_url.length > TEXT_LIMITS.url
      ? t('editor.v.maxChars', { max: TEXT_LIMITS.url })
      : validateHttpUrl(payload.cover_image_url);
    if (m) errors.cover = m;
  }
  return { errors, payload };
}

const SERVER_FIELD: Record<string, TripFormField> = {
  name: 'name',
  description: 'description',
  start_date: 'start_date',
  end_date: 'end_date',
  cover_image_url: 'cover',
};

/**
 * Plain-language field messages for the `issues` of a 422 from POST/PATCH /trips, read by code and params through
 * the shared translator (modules/serverIssues.ts, FP-15): never by the English text of the message. Issues whose
 * path is not a field of this form are dropped, so an empty result means "nothing to point at".
 */
export function mapServerIssues(issues: readonly ServerIssue[] | undefined): FieldErrors<TripFormField> {
  return fieldErrorsFromIssues(issues, SERVER_FIELD, tripFieldText);
}

/** The trip form's own wording for the codes its fields can get; null keeps the shared text. */
function tripFieldText(field: TripFormField, issue: ServerIssue): string | null {
  const max = typeof issue.params?.['maximum'] === 'number' ? (issue.params['maximum'] as number) : null;
  switch (field) {
    case 'name':
      if (issue.code === 'too_small') return t('validation.nameRequired');
      if (issue.code === 'too_big') return t('validation.nameTooLong', { max: max ?? LIMITS.tripName });
      if (issue.code === 'invalid_string') return t('validation.nameNul'); // the name's only pattern is "no NUL"
      return t('validation.nameCheck');
    case 'start_date':
    case 'end_date':
      if (issue.code === 'date_order') return t('validation.endBeforeStart');
      if (issue.code === 'date_conflict') return null; // the trip's dates against its stops: the shared text
      if (issue.code === 'year_min') return yearMessage();
      return t(field === 'start_date' ? 'validation.startInvalid' : 'validation.endInvalid');
    case 'cover':
      if (issue.code === 'too_big') return t('editor.v.maxChars', { max: max ?? TEXT_LIMITS.url });
      return t('validation.coverScheme');
    case 'description':
      if (issue.code === 'too_big') return t('editor.v.maxChars', { max: max ?? TEXT_LIMITS.description });
      return t('validation.descriptionNul');
    default:
      return null;
  }
}

export function validateDestinationFields(f: {
  city_name: string; country: string; start_date: string | null; end_date: string | null;
}): FieldErrors<'city_name' | 'country' | 'start_date' | 'end_date'> {
  const errors: FieldErrors<'city_name' | 'country' | 'start_date' | 'end_date'> = {};
  if (!f.city_name.trim()) errors.city_name = t('editor.v.destName');
  else if (f.city_name.trim().length > LIMITS.city) errors.city_name = t('editor.v.maxChars', { max: LIMITS.city });
  if (!f.country.trim()) errors.country = t('editor.v.country');
  else if (f.country.trim().length > LIMITS.country) errors.country = t('editor.v.maxChars', { max: LIMITS.country });
  if (f.start_date && !isStorableDate(f.start_date)) errors.start_date = t('editor.v.dateInvalid');
  if (f.end_date && !isStorableDate(f.end_date)) errors.end_date = t('editor.v.dateInvalid');
  if (!errors.start_date && !errors.end_date && f.start_date && f.end_date && f.start_date > f.end_date) {
    errors.end_date = t('editor.v.departureBeforeArrival');
  }
  return errors;
}

export function validateActivityFields(f: {
  name: string; time: string | null; maps_url: string | null;
}): FieldErrors<'name' | 'time' | 'maps_url'> {
  const errors: FieldErrors<'name' | 'time' | 'maps_url'> = {};
  const name = f.name.trim();
  if (!name) errors.name = t('editor.v.placeName');
  else if (name.length > LIMITS.activityName) errors.name = t('editor.v.maxChars', { max: LIMITS.activityName });
  if (f.time && !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(f.time)) errors.time = t('editor.v.timeFormat');
  const url = (f.maps_url ?? '').trim();
  if (url.length > TEXT_LIMITS.url) errors.maps_url = t('editor.v.maxChars', { max: TEXT_LIMITS.url });
  else if (url && !safeHttpUrl(url)) errors.maps_url = t('validation.coverScheme');
  return errors;
}

/** The API rejects NUL characters anywhere in a body; drop them from typed/pasted text. */
export function cleanText(s: string): string {
  return s.replace(/\u0000/g, '');
}

/** Error message for a link field that must be an absolute http(s) URL, or null when fine/empty. */
export function validateHttpUrl(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  return safeHttpUrl(v) ? null : t('validation.coverScheme');
}

/** True when `errors` has no messages. */
export function isValid(errors: Record<string, string | undefined>): boolean {
  return Object.values(errors).every((m) => !m);
}

// ---------------------------------------------------------------------------
// Route stops and summaries
// ---------------------------------------------------------------------------

export interface RouteStop {
  key: string;
  destId: string;
  number: number;
  name: string;
  label: string;
  dates: string;
  coords: [number, number] | null;
  color: string;
}

/**
 * The numbered stops of the overview map (and the "Cities" cards), exactly the
 * demo's shape: number = visiting order, colour = palette cycled, the second
 * visit of a city labelled "(return)". Destinations without coordinates keep
 * their number but have `coords: null` (listed, not mapped).
 */
export function routeStops(trip: Pick<ETrip, 'destinations'>): RouteStop[] {
  const seen = new Map<string, number>();
  return trip.destinations.map((d, i) => {
    const norm = d.city_name.trim().toLowerCase();
    const visits = (seen.get(norm) ?? 0) + 1;
    seen.set(norm, visits);
    return {
      key: d._key,
      destId: d.id,
      number: i + 1,
      name: d.city_name.trim(),
      label: visits > 1 ? `${d.city_name.trim()} (return)` : d.city_name.trim(),
      dates: shortRange(d.start_date, d.end_date),
      coords: toCoords(d.lat, d.lng) ?? null,
      color: dayColor(i),
    };
  });
}

export interface TripSummary {
  cities: number;
  days: number;
  places: number;
  unlocated: number;
}

export function tripSummary(trip: Pick<ETrip, 'destinations'>): TripSummary {
  let days = 0;
  let places = 0;
  let unlocated = 0;
  for (const d of trip.destinations) {
    days += d.days.filter((x) => x.activities.length > 0).length;
    for (const day of d.days) {
      for (const a of day.activities) {
        places += 1;
        if (!a.is_generic && !toCoords(a.lat, a.lng)) unlocated += 1;
      }
    }
  }
  return { cities: trip.destinations.length, days, places, unlocated };
}

export interface ChecklistItem {
  id: 'name' | 'dates' | 'cities' | 'places' | 'located';
  done: boolean;
  text: string;
  /** Not blocking: sharing works without it. */
  optional: boolean;
}

/** "What is left before this looks like the demo": the share step's checklist. */
export function publishChecklist(trip: ETrip): ChecklistItem[] {
  const s = tripSummary(trip);
  return [
    { id: 'name', done: trip.name.trim().length > 0, text: t('editor.check.name'), optional: false },
    { id: 'cities', done: s.cities > 0, text: s.cities > 0 ? plural('editor.check.destinations', s.cities) : t('editor.check.addDestination'), optional: false },
    { id: 'places', done: s.places > 0, text: s.places > 0 ? plural('editor.check.places', s.places) : t('editor.check.addPlace'), optional: false },
    { id: 'dates', done: !!trip.start_date && !!trip.end_date, text: trip.start_date && trip.end_date ? t('editor.check.datesSet') : t('editor.check.datesOptional'), optional: true },
    { id: 'located', done: s.unlocated === 0, text: s.unlocated === 0 ? t('editor.check.located') : plural('editor.check.unlocated', s.unlocated), optional: true },
  ];
}

// ---------------------------------------------------------------------------
// Trip-level helpers
// ---------------------------------------------------------------------------

/** The distinct non-empty countries across all destinations, in first-seen order. */
export function tripCountries(trip: ETrip): string[] {
  return Array.from(new Set(trip.destinations.map((d) => d.country).filter(Boolean))) as string[];
}
