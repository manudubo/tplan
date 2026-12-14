/**
 * Transit legs between two stops of a trip (TRANSIT-01): the pure rules shared by the editor and
 * the viewers. No DOM, no network.
 *
 * Times are wall-clock readings at the place they refer to ("depart Tokyo 09:30, arrive Osaka
 * 12:05"), never converted: the API stores them without a time zone. They travel as
 * `YYYY-MM-DDTHH:MM` (what <input type="datetime-local"> produces) and come back as
 * `YYYY-MM-DD HH:MM:SS`; `toLocalInput` makes both the same.
 *
 * `reference_code` is the owner's booking reference: it is never logged, never put in a title or
 * an aria-label, and the public share payload does not carry it.
 */

import type { ApiTransit, ApiTransitMode } from '@/types';
import { addDays, isIsoDate } from '@/modules/dates';
import { formatDay, t, type MessageKey } from '@/i18n';

const modeEntry = (value: ApiTransitMode, key: MessageKey): { value: ApiTransitMode; readonly label: string } => ({
  value,
  get label(): string { return t(key); },
});

export const TRANSIT_MODES: ReadonlyArray<{ value: ApiTransitMode; readonly label: string }> = [
  modeEntry('flight', 'transit.mode.flight'),
  modeEntry('train', 'transit.mode.train'),
  modeEntry('bus', 'transit.mode.bus'),
  modeEntry('car', 'transit.mode.car'),
  modeEntry('ferry', 'transit.mode.ferry'),
  modeEntry('other', 'transit.mode.other'),
];

/** The API's column limits (backend/src/validation/schemas.ts). */
export const TRANSIT_LIMITS = { carrier: 100, number: 40, place: 255, reference: 64, notes: 2000 } as const;

export function transitModeLabel(mode: string): string {
  return TRANSIT_MODES.find((m) => m.value === mode)?.label ?? t('transit.mode.unknown');
}

export function isTransitMode(value: unknown): value is ApiTransitMode {
  return TRANSIT_MODES.some((m) => m.value === value);
}

const LOCAL_RE = /^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/;

/**
 * `YYYY-MM-DDTHH:MM` for a stored or typed local time, or '' when it is empty or not a real local
 * date and time. Seconds are dropped (the editor works to the minute). A value with a zone suffix
 * ("Z", "+09:00") is not a wall-clock reading and reads as ''.
 */
export function toLocalInput(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const m = LOCAL_RE.exec(value.trim());
  if (!m || !isIsoDate(m[1]!) || m[1]!.startsWith('0000-')) return '';
  return `${m[1]}T${m[2]}:${m[3]}`;
}

export interface TransitDraft {
  mode: string;
  carrier: string;
  number: string;
  from_place: string;
  to_place: string;
  /** `YYYY-MM-DDTHH:MM` or ''. */
  depart_at: string;
  arrive_at: string;
  reference_code: string;
  notes: string;
}

export type TransitField = keyof TransitDraft;
export type TransitErrors = Partial<Record<TransitField, string>>;

const textLimit: Array<[TransitField, number]> = [
  ['carrier', TRANSIT_LIMITS.carrier],
  ['number', TRANSIT_LIMITS.number],
  ['from_place', TRANSIT_LIMITS.place],
  ['to_place', TRANSIT_LIMITS.place],
  ['reference_code', TRANSIT_LIMITS.reference],
  ['notes', TRANSIT_LIMITS.notes],
];

/** What the arrival field says when the leg would arrive before it leaves. */
export const arrivalBeforeDeparture = (): string => t('editor.transit.arrivalBeforeDeparture');

/**
 * Client-side mirror of CreateTransitSchema (blocking problems only). Same date rules as the rest of
 * the editor: a real calendar date, and the end not before the start (equal is fine, like a one-day
 * stop). The dates of a leg come from its stops (see `composeLegTime`), so there is no "outside the
 * trip dates" check: a stop's own dates are already checked where they are edited.
 */
export function validateTransitFields(f: TransitDraft): { errors: TransitErrors } {
  const errors: TransitErrors = {};

  if (!isTransitMode(f.mode)) errors.mode = t('editor.transit.chooseKind');
  for (const [field, max] of textLimit) {
    if (f[field].length > max) errors[field] = t('editor.v.maxChars', { max });
  }

  const depart = f.depart_at.trim();
  const arrive = f.arrive_at.trim();
  if (depart && !toLocalInput(depart)) errors.depart_at = t('editor.transit.departureInvalid');
  if (arrive && !toLocalInput(arrive)) errors.arrive_at = t('editor.transit.arrivalInvalid');
  if (!errors.depart_at && !errors.arrive_at && depart && arrive && toLocalInput(arrive) < toLocalInput(depart)) {
    errors.arrive_at = arrivalBeforeDeparture();
  }
  return { errors };
}

// ---------------------------------------------------------------------------
// Dates come from the stops; the user only types a time of day
// ---------------------------------------------------------------------------

/**
 * The API column is a timestamp, so a leg with a date but no time of day is stored at 00:00 and
 * 00:00 reads as "no time" everywhere (editor and viewers). A flight at exactly midnight is
 * therefore shown as "no time"; a minute later it is not.
 */
export const NO_TIME = '00:00';

type StopDates = { start_date: string | null; end_date: string | null };

/** The day a leg leaves: the last day of the stop it leaves. Null while that stop has no date. */
export function departDateOf(from: StopDates): string | null {
  const d = from.end_date && isIsoDate(from.end_date) ? from.end_date : from.start_date;
  return d && isIsoDate(d) ? d : null;
}

/** The day a leg arrives: the first day of the stop it reaches (+1 for an overnight leg). Null while that stop has no date. */
export function arriveDateOf(to: StopDates, nextDay = false): string | null {
  const d = to.start_date && isIsoDate(to.start_date) ? to.start_date : to.end_date;
  if (!d || !isIsoDate(d)) return null;
  return nextDay ? addDays(d, 1) : d;
}

/** `HH:MM` the user typed or the stored value carries; '' for no value or for 00:00 ("no time"). */
export function timeOfDay(value: string | null | undefined): string {
  const t = toLocalInput(value).slice(11);
  return t === NO_TIME ? '' : t;
}

/** The stored `YYYY-MM-DDTHH:MM` for a derived date plus an optional time of day (null: no date yet). */
export function composeLegTime(date: string | null, time: string): string | null {
  if (!date) return null;
  const t = /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : NO_TIME;
  return `${date}T${t}`;
}

/** Does the stored arrival fall after the day the destination stop starts (an overnight leg)? */
export function isNextDayArrival(arriveAt: string, to: StopDates): boolean {
  const arrive = toLocalInput(arriveAt).slice(0, 10);
  const base = arriveDateOf(to);
  return !!arrive && !!base && arrive > base;
}

/** "Fri 30 Jan" for a derived date, or '' when the stop has none. */
export function legDateLabel(date: string | null): string {
  return date ? formatDay(date, { weekday: 'short', day: 'numeric', month: 'short' }) : '';
}

/** Plain-language messages for the `issues` of a 422 from the transit endpoints, by draft field. */
export function mapTransitIssues(issues: ReadonlyArray<{ path: string; message: string }> | undefined): TransitErrors {
  const out: TransitErrors = {};
  for (const issue of issues ?? []) {
    const field = issue.path.split('.')[0] as string;
    if (field === 'arrive_at' && !out.arrive_at) out.arrive_at = arrivalBeforeDeparture();
    else if (field === 'depart_at' && !out.depart_at) out.depart_at = t('editor.transit.departureInvalid');
    else if (field === 'mode' && !out.mode) out.mode = t('editor.transit.chooseKind');
    else if (field in LABELS && !out[field as TransitField]) out[field as TransitField] = t('editor.transit.check', { field: t(LABELS[field]!) });
  }
  return out;
}

const LABELS: Record<string, MessageKey> = {
  carrier: 'editor.transit.field.carrier',
  number: 'editor.transit.field.number',
  from_place: 'editor.transit.field.from_place',
  to_place: 'editor.transit.field.to_place',
  reference_code: 'editor.transit.field.reference_code',
  notes: 'editor.transit.field.notes',
};

// ---------------------------------------------------------------------------
// Reading legs
// ---------------------------------------------------------------------------

/** Legs ordered the way the route reads: order_index, then id. A copy. */
export function sortTransits<T extends Pick<ApiTransit, 'order_index' | 'id'>>(legs: readonly T[]): T[] {
  return [...legs].sort((a, b) => a.order_index - b.order_index || Number(a.id) - Number(b.id) || a.id.localeCompare(b.id));
}

/** "Sun 1 Mar" for a stored local time; '' when unusable. */
function dayLabel(local: string): string {
  return formatDay(local.slice(0, 10), { weekday: 'short', day: 'numeric', month: 'short' });
}

/**
 * When a leg runs, as text: "Sun 1 Mar, 09:30 to 11:45", "Sun 1 Mar, 22:00 to Mon 2 Mar, 06:10",
 * "Sun 1 Mar, 09:30" (departure only), "Sun 1 Mar" (a day without a time), "Arrives Sun 1 Mar, 11:45", or '' with no times.
 * Wall-clock readings, so no duration is derived (the stops may sit in different time zones).
 */
export function describeTransitTimes(leg: Pick<ApiTransit, 'depart_at' | 'arrive_at'>): string {
  const dep = toLocalInput(leg.depart_at);
  const arr = toLocalInput(leg.arrive_at);
  // 00:00 is "no time": only the day is shown.
  const part = (v: string): string => (v.slice(11) === NO_TIME ? dayLabel(v) : `${dayLabel(v)}, ${v.slice(11)}`);
  if (dep && arr) {
    if (dep.slice(0, 10) === arr.slice(0, 10)) {
      if (arr.slice(11) === NO_TIME) return part(dep);
      return dep.slice(11) === NO_TIME ? t('transit.arrivesAt', { day: dayLabel(dep), time: arr.slice(11) }) : t('transit.range', { from: part(dep), to: arr.slice(11) });
    }
    return t('transit.range', { from: part(dep), to: part(arr) });
  }
  if (dep) return part(dep);
  if (arr) return t('transit.arrives', { when: part(arr) });
  return '';
}

/** "Flight JL 082" / "Hikari 503" / "Train": what the leg is called. */
export function describeTransitName(leg: Pick<ApiTransit, 'mode' | 'carrier' | 'number'>): string {
  const mode = transitModeLabel(leg.mode);
  const carrier = (leg.carrier ?? '').trim();
  const number = (leg.number ?? '').trim();
  const name = [carrier, number].filter(Boolean).join(' ');
  if (!name) return mode;
  return `${mode} ${name}`;
}

// ---------------------------------------------------------------------------
// The trip viewer
// ---------------------------------------------------------------------------

/** One leg as the viewers show it: plain strings, no markup. '' means "nothing to show". */
export interface TransitLegView {
  id: string;
  mode: ApiTransitMode;
  /** "Train Hikari 503" */
  name: string;
  /** "Tokyo to Kyoto" */
  route: string;
  /** Position in the route (0-based) of the stop the leg leaves / reaches. */
  fromIndex: number;
  toIndex: number;
  /** "Tokyo Station to Kyoto Station" */
  places: string;
  /** "Sun 1 Mar, 09:30 to 11:45" */
  when: string;
  /** Owner only: the API leaves it out of the public payload. */
  reference: string;
  notes: string;
}

/**
 * The legs of a trip for display, in route order (by the stop they leave, then their own order).
 * `destinations` must be in the order the viewer lists them. A leg whose stop is not in the list is
 * skipped; an unknown mode reads as "Other".
 */
export function transitLegViews(
  legs: readonly ApiTransit[] | undefined,
  destinations: ReadonlyArray<{ id: string | number; city_name: string }>,
): TransitLegView[] {
  const index = new Map(destinations.map((d, i) => [String(d.id), i]));
  const out: TransitLegView[] = [];
  for (const leg of sortTransits(legs ?? [])) {
    const fromIndex = index.get(String(leg.from_destination_id));
    const toIndex = index.get(String(leg.to_destination_id));
    if (fromIndex === undefined || toIndex === undefined) continue;
    const mode: ApiTransitMode = isTransitMode(leg.mode) ? leg.mode : 'other';
    const fromPlace = (leg.from_place ?? '').trim();
    const toPlace = (leg.to_place ?? '').trim();
    out.push({
      id: String(leg.id),
      mode,
      name: describeTransitName({ mode, carrier: leg.carrier, number: leg.number }),
      route: t('transit.route', { from: destinations[fromIndex]!.city_name, to: destinations[toIndex]!.city_name }),
      fromIndex,
      toIndex,
      places: fromPlace && toPlace ? t('transit.route', { from: fromPlace, to: toPlace }) : fromPlace || toPlace,
      when: describeTransitTimes(leg),
      reference: (leg.reference_code ?? '').trim(),
      notes: (leg.notes ?? '').trim(),
    });
  }
  // Array.prototype.sort is stable: legs from one stop keep their own order.
  return out.sort((a, b) => a.fromIndex - b.fromIndex);
}
