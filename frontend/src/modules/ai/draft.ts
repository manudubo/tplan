/**
 * The trip a model drafted, checked before anyone sees it (docs/design/AI-ITINERARY-BYOK.md, section 8).
 *
 * Model output is untrusted input. This module is the browser half of the contract; the server
 * (backend/src/validation/import.ts, POST /api/trips/import) is the authority and checks again with the
 * same field rules. contracts/ai-draft-corpus.json holds both sides to the same verdicts.
 *
 * What it does, in order:
 *  - checks the structure against the JSON Schema generated from the server's zod schema (planSchema.ts,
 *    audit 2026-12-12 AI-07): types, nullability, required keys, list caps. No hand-written copy of those rules;
 *  - rebuilds the draft from known keys only (nothing the model adds survives), so no field it was not
 *    asked for can reach the preview or the API;
 *  - cleans every string (control and invisible characters out, length clamped to what the API stores);
 *  - rejects drafts that are too big (destinations, days, activities) or whose dates do not fit together
 *    (a day outside its destination, a destination outside the trip or the requested window, two
 *    overlapping destinations). Dates are never repaired;
 *  - clamps coordinates: out of range, (0,0), or far from the stop they belong to become "no
 *    coordinates" and say so in `warnings`. A place is never moved.
 *
 * Pure: no DOM, no network. The text it returns is rendered with textContent only.
 */

import { t } from '@/i18n';
import { haversineKm, MAX_PLACE_DISTANCE_KM } from '../placeScope';
import { validateJson, type SchemaIssue } from './jsonSchema';
import { AI_PLAN_SCHEMA } from './planSchema';

/**
 * Same caps as backend/src/validation/import.ts (IMPORT_LIMITS). The per-list ones are enforced by the generated
 * schema (maxItems); tests/ai-plan-schema.test.ts holds these numbers to it. The totals are not in the schema.
 */
export const DRAFT_LIMITS = {
  destinations: 20,
  daysPerDestination: 31,
  activitiesPerDay: 12,
  totalDays: 120,
  totalActivities: 600,
} as const;

/** Column sizes (backend/src/validation/schemas.ts); notes has no column cap, this one keeps the preview readable. */
export const FIELD_MAX = { name: 255, city: 255, country: 100, label: 255, notes: 1000, description: 2000 } as const;

export type { DraftActivity, DraftDay, DraftHotel, DraftDestination, TripDraft } from '@/types/aiDraft';
import type { DraftActivity, DraftDay, DraftHotel, DraftDestination, TripDraft } from '@/types/aiDraft';

/** A place or field the checker changed or doubts. `path` is dotted (destinations.0.days.1.activities.2). */
export interface DraftWarning {
  path: string;
  message: string;
}

export type DraftResult =
  | { ok: true; draft: TripDraft; warnings: DraftWarning[] }
  | { ok: false; errors: string[] };

export interface DraftWindow {
  /** First and last date the person asked for (YYYY-MM-DD). The draft must stay inside. */
  start: string;
  end: string;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Control characters (NUL, tabs, newlines) become spaces; invisible formatting characters (bidi overrides, zero-width) are removed. */
const CONTROL = /[\p{Cc}\u2028\u2029]/gu;
const FORMAT = /\p{Cf}/gu;

/** A string the API can store: invisible characters out, whitespace collapsed, trimmed, at most `max` code points. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const s = v.normalize('NFC').replace(FORMAT, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max).join('').trim();
}

/** A model label without separators left hanging at its edges ("Old town -", ": Markets"). */
export function tidyLabel(s: string): string {
  return s.replace(/^[\s\-\u2013\u2014:;,.|/]+|[\s\-\u2013\u2014:;,.|/]+$/g, '');
}

/** Free text that may keep line breaks (notes): same cleaning, newlines kept as single line feeds. */
export function cleanNotes(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const s = v
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(FORMAT, '')
    .replace(CONTROL, (c) => (c === '\n' ? c : ' '))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max).join('').trim();
}

/** A real calendar day, year 0001..9999 (the API refuses year 0000), exactly YYYY-MM-DD. */
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || v.startsWith('0000-')) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function parseCoord(v: unknown, limit: number): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isFinite(n) || Math.abs(n) > limit) return null;
  return Math.round(n * 1e6) / 1e6;
}

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function normalizeTime(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(v.trim());
  if (!m) return null;
  const t = `${m[1]!.padStart(2, '0')}:${m[2]}`;
  return CLOCK.test(t) ? t : null;
}

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

interface Located {
  lat: number | null;
  lng: number | null;
}

/**
 * The pair a model gave, or null/null with a warning. Both axes must be in range, (0,0) is the
 * "unknown" a model prints when it has no idea, and with an anchor (the stop) a point farther than
 * the editor's own place radius is dropped instead of drawn somewhere wrong.
 */
function clampPoint(
  rawLat: unknown,
  rawLng: unknown,
  anchor: Located | null,
  path: string,
  what: string,
  warnings: DraftWarning[],
): Located {
  const none: Located = { lat: null, lng: null };
  if ((rawLat === undefined || rawLat === null) && (rawLng === undefined || rawLng === null)) return none;
  const lat = parseCoord(rawLat, 90);
  const lng = parseCoord(rawLng, 180);
  if (lat === null || lng === null) {
    warnings.push({ path, message: t('ai.draft.coordsInvalid', { what }) });
    return none;
  }
  if (lat === 0 && lng === 0) {
    warnings.push({ path, message: t('ai.draft.coordsZero', { what }) });
    return none;
  }
  if (anchor && anchor.lat !== null && anchor.lng !== null) {
    const km = haversineKm({ lat, lng }, { lat: anchor.lat, lng: anchor.lng });
    if (km > MAX_PLACE_DISTANCE_KM) {
      warnings.push({
        path,
        message: t('ai.draft.coordsFar', { what, km: Math.round(km), max: MAX_PLACE_DISTANCE_KM }),
      });
      return none;
    }
  }
  return { lat, lng };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Parse the JSON a model returned: plain JSON, or JSON wrapped in a Markdown code fence. */
export function parseModelJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  let body = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(body);
  if (fence) body = fence[1]!.trim();
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false, error: t('ai.draft.notJson') };
  }
}

/** Codes the schema let through (strings): trimmed, upper-cased, two letters, no repeats. */
function countryCodes(v: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const c of v ?? []) {
    const code = c.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code) && !out.includes(code)) out.push(code);
  }
  return out;
}

// The structure the generated schema guarantees once validateJson found no issue. Strings and numbers are still
// raw: cleaning, clamping and date checks below are the normalisation the schema does not express.
type Coord = number | string | null | undefined;
interface RawActivity {
  name: string;
  time?: string | null;
  notes?: string | null;
  is_optional?: boolean;
  lat?: Coord;
  lng?: Coord;
}
interface RawDay {
  date: string;
  label?: string | null;
  activities?: RawActivity[];
}
interface RawDestination {
  city_name: string;
  country: string;
  start_date?: string | null;
  end_date?: string | null;
  lat?: Coord;
  lng?: Coord;
  hotel?: { name: string; lat?: Coord; lng?: Coord } | null;
  days?: RawDay[];
}
interface RawTrip {
  name: string;
  description?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  countries?: string[];
  destinations: RawDestination[];
}

/**
 * The plain-language reason for a schema issue: the messages the planner already showed for these cases, and one
 * general sentence that names the field for anything else.
 */
function issueMessage(issue: SchemaIssue, raw: unknown): string {
  const p = issue.path;
  const k = issue.keyword;
  const missing = (name: string): boolean => k === 'required' && issue.property === name;
  const root = raw as Record<string, unknown>;
  const dests = (Array.isArray(root?.['destinations']) ? root['destinations'] : []) as unknown[];
  const field = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined);
  const cityOf = (i: number): string => cleanText(field(dests[i], 'city_name'), FIELD_MAX.city) || t('ai.draft.destination', { n: i + 1 });

  if (p.length === 0) {
    if (k === 'type') return t('ai.draft.notTrip');
    if (missing('destinations')) return t('ai.draft.noDestinations');
    if (missing('name')) return t('ai.draft.noName');
  }
  if (p.length === 1) {
    if (p[0] === 'destinations') {
      if (k === 'maxItems') return t('ai.draft.tooManyDestinations', { max: issue.limit });
      return t('ai.draft.noDestinations');
    }
    if (p[0] === 'name') return t('ai.draft.noName');
    if (p[0] === 'start_date') return t('ai.draft.badStart');
    if (p[0] === 'end_date') return t('ai.draft.badEnd');
  }
  if (p[0] === 'destinations' && typeof p[1] === 'number') {
    const i = p[1];
    const n = i + 1;
    if (p.length === 2) {
      if (k === 'type') return t('ai.draft.destNotObject', { n });
      if (missing('city_name')) return t('ai.draft.destNoCity', { n });
      if (missing('country')) return t('ai.draft.destNoCountry', { n });
    }
    if (p.length === 3) {
      if (p[2] === 'city_name') return t('ai.draft.destNoCity', { n });
      if (p[2] === 'country') return t('ai.draft.destNoCountry', { n });
      if (p[2] === 'start_date' || p[2] === 'end_date') return t('ai.draft.badDateKey', { city: cityOf(i), key: p[2] });
      if (p[2] === 'days') {
        if (k === 'maxItems') return t('ai.draft.tooManyDays', { city: cityOf(i), max: issue.limit });
        return t('ai.draft.daysNotList', { n });
      }
    }
    if (p[2] === 'days' && typeof p[3] === 'number') {
      const j = p[3];
      const city = cityOf(i);
      const day = (field(dests[i], 'days') as unknown[] | undefined)?.[j];
      const date = typeof field(day, 'date') === 'string' ? String(field(day, 'date')) : String(j + 1);
      if (p.length === 4) {
        if (k === 'type') return t('ai.draft.dayNotObject', { city, n: j + 1 });
        if (missing('date')) return t('ai.draft.dayNoDate', { city, n: j + 1 });
      }
      if (p.length === 5 && p[4] === 'date') return t('ai.draft.dayNoDate', { city, n: j + 1 });
      if (p.length === 5 && p[4] === 'activities') {
        if (k === 'maxItems') return t('ai.draft.tooManyActs', { city, date, max: issue.limit });
        return t('ai.draft.actsNotList', { city, date });
      }
    }
  }
  return t('ai.draft.shape', { field: p.length > 0 ? p.join('.') : '-' });
}

/** The text keys the checks below already handle when they are missing or not a string (see validateDraft). */
const NAME_KEYS = new Set(['name', 'city_name', 'country']);

function isNameIssue(i: SchemaIssue): boolean {
  if (i.keyword === 'required') return NAME_KEYS.has(i.property);
  return i.keyword === 'type' && NAME_KEYS.has(String(i.path[i.path.length - 1]));
}

/**
 * Check a parsed model answer against the contract. `window` is the date range the person asked for;
 * a draft whose dates leave it is rejected, not trimmed.
 */
export function validateDraft(raw: unknown, window: DraftWindow): DraftResult {
  const issues = validateJson(AI_PLAN_SCHEMA, raw);
  if (issues.some((i) => !isNameIssue(i))) {
    return { ok: false, errors: [...new Set(issues.map((i) => issueMessage(i, raw)))].slice(0, 12) };
  }
  // Only names are missing or not text: the checks below read them through cleanText, which gives '' for those, and
  // report them as before (no trip name or city: rejected with the other problems; no activity or hotel name: dropped).
  const trip = raw as RawTrip;

  const errors: string[] = [];
  const warnings: DraftWarning[] = [];

  const name = cleanText(trip.name, FIELD_MAX.name);
  if (!name) errors.push(t('ai.draft.noName'));

  let tripStart: string | null = null;
  let tripEnd: string | null = null;
  if (trip.start_date != null) {
    if (isCalendarDate(trip.start_date)) tripStart = trip.start_date;
    else errors.push(t('ai.draft.badStart'));
  }
  if (trip.end_date != null) {
    if (isCalendarDate(trip.end_date)) tripEnd = trip.end_date;
    else errors.push(t('ai.draft.badEnd'));
  }
  tripStart ??= window.start;
  tripEnd ??= window.end;
  if (tripStart > tripEnd) errors.push(t('ai.draft.endsBefore'));
  if (tripStart < window.start || tripEnd > window.end) {
    errors.push(t('ai.draft.outsideRange', { start: window.start, end: window.end }));
  }

  let totalDays = 0;
  let totalActivities = 0;
  const destinations: DraftDestination[] = [];

  trip.destinations.forEach((rd, i) => {
    const dp = `destinations.${i}`;
    const city = cleanText(rd.city_name, FIELD_MAX.city);
    const country = cleanText(rd.country, FIELD_MAX.country);
    if (!city) errors.push(t('ai.draft.destNoCity', { n: i + 1 }));
    if (!country) errors.push(t('ai.draft.destNoCountry', { n: i + 1 }));

    const destPoint = clampPoint(rd.lat, rd.lng, null, dp, city || t('ai.draft.destination', { n: i + 1 }), warnings);

    const days: DraftDay[] = [];
    const seen = new Set<string>();
    (rd.days ?? []).forEach((rday, j) => {
      const yp = `${dp}.days.${j}`;
      const date = rday.date;
      if (!isCalendarDate(date)) {
        errors.push(t('ai.draft.dayNoDate', { city, n: j + 1 }));
        return;
      }
      if (seen.has(date)) errors.push(t('ai.draft.dayDuplicate', { city, date }));
      seen.add(date);
      if (date < window.start || date > window.end) {
        errors.push(t('ai.draft.dayOutside', { city, date, start: window.start, end: window.end }));
      }

      const activities: DraftActivity[] = [];
      (rday.activities ?? []).forEach((ra, k) => {
        const ap = `${yp}.activities.${k}`;
        const aname = cleanText(ra.name, FIELD_MAX.name);
        if (!aname) {
          warnings.push({ path: ap, message: t('ai.draft.actNoName') });
          return;
        }
        const point = clampPoint(ra.lat, ra.lng, destPoint, ap, aname, warnings);
        const rawTime = ra.time;
        const time = normalizeTime(rawTime);
        if (rawTime != null && rawTime !== '' && time === null) {
          warnings.push({ path: ap, message: t('ai.draft.badTime', { name: aname }) });
        }
        activities.push({
          name: aname,
          time,
          notes: cleanNotes(ra.notes, FIELD_MAX.notes) || null,
          is_optional: ra.is_optional === true,
          lat: point.lat,
          lng: point.lng,
        });
      });
      totalDays++;
      totalActivities += activities.length;
      days.push({ date, label: tidyLabel(cleanText(rday.label, FIELD_MAX.label)) || null, activities });
    });

    let start: string | null = null;
    let end: string | null = null;
    for (const key of ['start_date', 'end_date'] as const) {
      const v = rd[key];
      if (v == null) continue;
      if (!isCalendarDate(v)) errors.push(t('ai.draft.badDateKey', { city: city || t('ai.draft.destination', { n: i + 1 }), key }));
      else if (key === 'start_date') start = v;
      else end = v;
    }
    const dates = days.map((d) => d.date).sort();
    start ??= dates[0] ?? null;
    end ??= dates[dates.length - 1] ?? null;
    if (start && end && start > end) errors.push(t('ai.draft.stopEndsBefore', { city }));
    if (start && start < tripStart!) errors.push(t('ai.draft.startsBeforeTrip', { city }));
    if (end && end > tripEnd!) errors.push(t('ai.draft.endsAfterTrip', { city }));
    for (const d of days) {
      if (start && d.date < start) errors.push(t('ai.draft.dayBeforeStop', { city, date: d.date }));
      if (end && d.date > end) errors.push(t('ai.draft.dayAfterStop', { city, date: d.date }));
    }

    let hotel: DraftHotel | null = null;
    const rh = rd.hotel;
    if (rh) {
      const hname = cleanText(rh.name, FIELD_MAX.name);
      if (hname) {
        const hp = clampPoint(rh.lat, rh.lng, destPoint, `${dp}.hotel`, hname, warnings);
        hotel = { name: hname, lat: hp.lat, lng: hp.lng };
      }
    }

    days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    destinations.push({
      city_name: city,
      country,
      start_date: start,
      end_date: end,
      lat: destPoint.lat,
      lng: destPoint.lng,
      hotel,
      days,
    });
  });

  if (totalDays > DRAFT_LIMITS.totalDays) errors.push(t('ai.draft.tooManyTotalDays', { max: DRAFT_LIMITS.totalDays }));
  if (totalActivities > DRAFT_LIMITS.totalActivities) {
    errors.push(t('ai.draft.tooManyTotalActs', { max: DRAFT_LIMITS.totalActivities }));
  }

  // Dated destinations may share a boundary day but not overlap (BIZ-07 in the database).
  const spans = destinations
    .map((d, i) => ({ i, city: d.city_name, start: d.start_date, end: d.end_date }))
    .filter((s): s is { i: number; city: string; start: string; end: string } => s.start !== null && s.end !== null)
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  let latest: { end: string; city: string } | null = null;
  for (const s of spans) {
    if (latest && s.start < latest.end) errors.push(t('ai.draft.overlap', { city: s.city, other: latest.city }));
    if (!latest || s.end > latest.end) latest = { end: s.end, city: s.city };
  }

  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)].slice(0, 12) };

  return {
    ok: true,
    warnings,
    draft: {
      name,
      description: cleanNotes(trip.description, FIELD_MAX.description) || null,
      start_date: tripStart,
      end_date: tripEnd,
      countries: countryCodes(trip.countries),
      destinations,
    },
  };
}

/** Counts shown in the preview header. */
export function draftCounts(d: TripDraft): { destinations: number; days: number; activities: number } {
  let days = 0;
  let activities = 0;
  for (const dest of d.destinations) {
    days += dest.days.length;
    for (const day of dest.days) activities += day.activities.length;
  }
  return { destinations: d.destinations.length, days, activities };
}
