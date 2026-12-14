import { describe, it, expect } from 'vitest';
import {
  cleanNotes,
  cleanText,
  draftCounts,
  DRAFT_LIMITS,
  isCalendarDate,
  parseModelJson,
  validateDraft,
  type DraftWindow,
} from '../src/modules/ai/draft';

const W: DraftWindow = { start: '2026-04-01', end: '2026-04-05' };

function trip(over: Record<string, unknown> = {}, dest: Record<string, unknown> = {}) {
  return {
    name: 'Trip',
    destinations: [{ city_name: 'Kyoto', country: 'Japan', lat: 35.01, lng: 135.76, days: [{ date: '2026-04-01', activities: [{ name: 'Temple' }] }], ...dest }],
    ...over,
  };
}

function ok(raw: unknown, w = W) {
  const r = validateDraft(raw, w);
  if (!r.ok) throw new Error(r.errors.join(' | '));
  return r;
}
function errors(raw: unknown, w = W): string[] {
  const r = validateDraft(raw, w);
  if (r.ok) throw new Error('expected a rejection');
  return r.errors;
}

describe('cleanText', () => {
  it('removes control and invisible characters and collapses spaces', () => {
    expect(cleanText('  a\u0000b\t\n c\u202Ed\u200B ', 50)).toBe('a b cd');
  });
  it('clamps by code points, not UTF-16 units', () => {
    expect(cleanText('x'.repeat(10) + '\u{1F600}', 10)).toBe('x'.repeat(10));
    expect(Array.from(cleanText('\u{1F600}'.repeat(5), 3))).toHaveLength(3);
  });
  it('is empty for non-strings', () => {
    expect(cleanText(42, 10)).toBe('');
    expect(cleanText(null, 10)).toBe('');
  });
  it('notes keep single line breaks but not control characters', () => {
    expect(cleanNotes('a\r\nb\n\n\n\nc\u0007d', 100)).toBe('a\nb\n\nc d');
  });
});

describe('isCalendarDate', () => {
  it.each(['2026-02-28', '2028-02-29', '0001-01-01'])('accepts %s', (d) => expect(isCalendarDate(d)).toBe(true));
  it.each(['2026-02-30', '2026-13-01', '0000-02-29', '2026-2-3', '26-02-03', '', 20260203, null])('rejects %s', (d) =>
    expect(isCalendarDate(d)).toBe(false),
  );
});

describe('parseModelJson', () => {
  it('parses plain JSON and a fenced block', () => {
    expect(parseModelJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseModelJson('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseModelJson('```\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
  });
  it('reports text that is not JSON', () => {
    expect(parseModelJson('Sure! Here is your trip').ok).toBe(false);
    expect(parseModelJson('').ok).toBe(false);
  });
});

describe('validateDraft: shape', () => {
  it('rejects non-objects and empty destination lists', () => {
    expect(errors(null)[0]).toMatch(/not a trip/);
    expect(errors([])[0]).toMatch(/not a trip/);
    expect(errors({ name: 'x' })[0]).toMatch(/no destinations/);
    expect(errors({ name: 'x', destinations: [] })[0]).toMatch(/no destinations/);
  });

  it('keeps only known keys (nothing the model adds survives)', () => {
    const r = ok(trip({ evil: '<script>', is_public: true, cover_image_url: 'javascript:1' }, { order_index: 5, hotel: { name: 'H', url: 'javascript:1' } }));
    expect(Object.keys(r.draft).sort()).toEqual(['countries', 'description', 'destinations', 'end_date', 'name', 'start_date']);
    expect(Object.keys(r.draft.destinations[0]!).sort()).toEqual(['city_name', 'country', 'days', 'end_date', 'hotel', 'lat', 'lng', 'start_date']);
    expect(r.draft.destinations[0]!.hotel).toEqual({ name: 'H', lat: null, lng: null });
    expect(JSON.stringify(r.draft)).not.toContain('javascript');
  });

  it('leaves markup as plain text (rendering uses textContent)', () => {
    const r = ok(trip({ name: '<img src=x onerror=alert(1)>' }));
    expect(r.draft.name).toBe('<img src=x onerror=alert(1)>');
  });

  it('fills trip dates from the request when the model omits them, derives stop dates from days', () => {
    const r = ok(trip());
    expect(r.draft.start_date).toBe(W.start);
    expect(r.draft.end_date).toBe(W.end);
    expect(r.draft.destinations[0]!.start_date).toBe('2026-04-01');
    expect(r.draft.destinations[0]!.end_date).toBe('2026-04-01');
  });

  it('normalises country codes', () => {
    expect(ok(trip({ countries: ['jp', ' JP ', 'xyz', 'fr'] })).draft.countries).toEqual(['JP', 'FR']);
  });

  it('drops activities without a name, with a warning', () => {
    const r = ok(trip({}, { days: [{ date: '2026-04-01', activities: [{ name: '  ' }, { name: 'Ok' }] }] }));
    expect(r.draft.destinations[0]!.days[0]!.activities.map((a) => a.name)).toEqual(['Ok']);
    expect(r.warnings.some((w) => /without a name/.test(w.message))).toBe(true);
  });

  // AI-07: the structure comes from the server's zod schema (generated JSON Schema). A value of the wrong type is
  // refused like the server refuses it, no longer skipped by a hand-written check.
  it('refuses values of the wrong type, as the server does, and names the field', () => {
    expect(errors(trip({ countries: ['jp', 5] }))).toEqual(['The answer does not follow the trip format at countries.1.']);
    expect(errors(trip({}, { days: [{ date: '2026-04-01', activities: [{ name: 'Ok' }, 'str'] }] }))).toEqual([
      'The answer does not follow the trip format at destinations.0.days.0.activities.1.',
    ]);
    expect(errors(trip({}, { hotel: 'Ryokan' }))[0]).toMatch(/destinations\.0\.hotel/);
    expect(errors(trip({}, { days: 'none' }))[0]).toMatch(/days is not a list/);
    expect(errors(trip({}, { days: [{ label: 'x' }] }))[0]).toMatch(/day 1 has no valid date/);
    expect(errors({ destinations: [{ city_name: 'K', country: 'J' }] })[0]).toMatch(/no name/);
    expect(errors({ name: 'T', destinations: [{ country: 'J' }] })[0]).toMatch(/no city name/);
    // Names keep their old handling: a missing trip name is reported with the other problems, a hotel or activity
    // without a name is dropped.
    expect(errors({ destinations: [{ city_name: 'K', country: 'J' }], start_date: '2026-04-03', end_date: '2026-04-02' })).toEqual([
      'The trip has no name.',
      'The trip ends before it starts.',
    ]);
    const kept = ok(trip({}, { hotel: { lat: 1 }, days: [{ date: '2026-04-01', activities: [{ notes: 'x' }, { name: 'Ok' }] }] }));
    expect(kept.draft.destinations[0]!.hotel).toBeNull();
    expect(kept.draft.destinations[0]!.days[0]!.activities.map((a) => a.name)).toEqual(['Ok']);
  });

  it('sorts days by date and counts them', () => {
    const r = ok(trip({}, { days: [{ date: '2026-04-03' }, { date: '2026-04-01', activities: [{ name: 'a' }, { name: 'b' }] }] }));
    expect(r.draft.destinations[0]!.days.map((d) => d.date)).toEqual(['2026-04-01', '2026-04-03']);
    expect(draftCounts(r.draft)).toEqual({ destinations: 1, days: 2, activities: 2 });
  });
});

describe('validateDraft: size limits (oversized output is rejected, not trimmed)', () => {
  const day = (n: number) => `2026-04-${String(n).padStart(2, '0')}`;
  it('too many destinations', () => {
    const dests = Array.from({ length: DRAFT_LIMITS.destinations + 1 }, (_, i) => ({ city_name: `C${i}`, country: 'X' }));
    expect(errors({ name: 'T', destinations: dests })[0]).toMatch(/more than 20 destinations/);
  });
  it('too many activities in a day', () => {
    const acts = Array.from({ length: 13 }, (_, i) => ({ name: `A${i}` }));
    expect(errors(trip({}, { days: [{ date: day(1), activities: acts }] })).join()).toMatch(/more than 12 activities/);
  });
  it('too many days in a stop', () => {
    const days = Array.from({ length: 32 }, (_, i) => ({ date: `2026-05-${String((i % 28) + 1).padStart(2, '0')}` }));
    expect(errors(trip({}, { days }), { start: '2026-05-01', end: '2026-06-30' }).join()).toMatch(/more than 31 days/);
  });
  it('too many days in total', () => {
    const month = (m: string) => ({
      city_name: `C${m}`,
      country: 'X',
      days: Array.from({ length: 31 }, (_, i) => ({ date: `2026-${m}-${String(i + 1).padStart(2, '0')}` })),
    });
    const raw = { name: 'T', destinations: [month('01'), month('03'), month('05'), month('07')] };
    expect(errors(raw, { start: '2026-01-01', end: '2026-12-31' }).join()).toMatch(/120 days in total/);
  });
  it('clamps long text instead of failing', () => {
    const r = ok(trip({ name: 'n'.repeat(400), description: 'd'.repeat(5000) }));
    expect(Array.from(r.draft.name)).toHaveLength(255);
    expect(Array.from(r.draft.description!)).toHaveLength(2000);
  });
});

describe('validateDraft: dates are coherent or the draft is rejected', () => {
  it('day outside the window the person asked for', () => {
    expect(errors(trip({}, { days: [{ date: '2026-04-09' }] })).join()).toMatch(/outside the range you asked for/);
  });
  it('trip dates outside the window', () => {
    expect(errors(trip({ start_date: '2026-03-01', end_date: '2026-04-02' })).join()).toMatch(/leave the range/);
  });
  it('stop dates that do not contain their days', () => {
    expect(errors(trip({}, { start_date: '2026-04-02', end_date: '2026-04-03' })).join()).toMatch(/before the stop starts/);
  });
  it('stop ends before it starts', () => {
    expect(errors(trip({}, { start_date: '2026-04-03', end_date: '2026-04-02', days: [] })).join()).toMatch(/ends before it starts/);
  });
  it('overlapping stops, but a shared boundary day is fine', () => {
    const a = (s: string, e: string) => ({ city_name: `S${s}`, country: 'X', start_date: s, end_date: e });
    expect(errors({ name: 'T', destinations: [a('2026-04-01', '2026-04-03'), a('2026-04-02', '2026-04-04')] }).join()).toMatch(/overlaps in time/);
    ok({ name: 'T', destinations: [a('2026-04-01', '2026-04-03'), a('2026-04-03', '2026-04-04')] });
  });
  it('a long stop that contains a later one overlaps with it', () => {
    const a = (c: string, s: string, e: string) => ({ city_name: c, country: 'X', start_date: s, end_date: e });
    const raw = { name: 'T', destinations: [a('Big', '2026-04-01', '2026-04-05'), a('Mid', '2026-04-02', '2026-04-03'), a('Late', '2026-04-04', '2026-04-05')] };
    expect(errors(raw).join()).toMatch(/overlaps/);
  });
  it('duplicate dates in one stop and invalid calendar dates', () => {
    expect(errors(trip({}, { days: [{ date: '2026-04-01' }, { date: '2026-04-01' }] })).join()).toMatch(/same date/);
    expect(errors(trip({}, { days: [{ date: '2026-02-30' }] })).join()).toMatch(/no valid date/);
    expect(errors(trip({ start_date: '2026-13-01' })).join()).toMatch(/not a valid date/);
  });
});

describe('validateDraft: coordinates are clamped, never moved', () => {
  const act = (extra: Record<string, unknown>) => trip({}, { days: [{ date: '2026-04-01', activities: [{ name: 'Spot', ...extra }] }] });
  const first = (r: ReturnType<typeof ok>) => r.draft.destinations[0]!.days[0]!.activities[0]!;

  it('keeps a good pair, rounded to 6 decimals, accepting numeric strings', () => {
    const r = ok(act({ lat: '35.0123456789', lng: 135.7681 }));
    expect(first(r)).toMatchObject({ lat: 35.012346, lng: 135.7681 });
  });
  it('removes out-of-range, non-numeric and half pairs, with a warning', () => {
    for (const bad of [{ lat: 91, lng: 10 }, { lat: 10, lng: 181 }, { lat: 'abc', lng: 1 }, { lat: 'NaN', lng: 1 }, { lat: 35, lng: null }, { lat: 1e999, lng: 1 }]) {
      const r = ok(act(bad));
      expect(first(r)).toMatchObject({ lat: null, lng: null });
      expect(r.warnings.length).toBeGreaterThan(0);
    }
  });
  it('removes 0,0', () => {
    const r = ok(act({ lat: 0, lng: 0 }));
    expect(first(r).lat).toBeNull();
    expect(r.warnings[0]!.message).toMatch(/0,0/);
  });
  it('removes a point more than 400 km from its stop, keeps one at 100 km', () => {
    expect(first(ok(act({ lat: 48.8584, lng: 2.2945 })))).toMatchObject({ lat: null, lng: null });
    const near = ok(act({ lat: 34.9671, lng: 135.7727 }));
    expect(first(near).lat).toBe(34.9671);
    const far = ok(act({ lat: 48.8584, lng: 2.2945 }));
    expect(far.warnings[0]!.message).toMatch(/km from the stop/);
  });
  it('without a stop coordinate there is nothing to measure against, range still applies', () => {
    const raw = trip({}, { lat: null, lng: null, days: [{ date: '2026-04-01', activities: [{ name: 'S', lat: 48.8, lng: 2.3 }, { name: 'T', lat: 95, lng: 2 }] }] });
    const acts = ok(raw).draft.destinations[0]!.days[0]!.activities;
    expect(acts[0]).toMatchObject({ lat: 48.8, lng: 2.3 });
    expect(acts[1]).toMatchObject({ lat: null, lng: null });
  });
  it('hotels follow the same rule', () => {
    const r = ok(trip({}, { hotel: { name: 'H', lat: 48.8, lng: 2.3 } }));
    expect(r.draft.destinations[0]!.hotel).toEqual({ name: 'H', lat: null, lng: null });
  });
  it('times: normalises and removes invalid', () => {
    expect(first(ok(act({ time: '9:05' }))).time).toBe('09:05');
    expect(first(ok(act({ time: '09:05:30' }))).time).toBe('09:05');
    const r = ok(act({ time: '25:00' }));
    expect(first(r).time).toBeNull();
    expect(r.warnings.some((w) => /time/.test(w.message))).toBe(true);
    expect(first(ok(act({ time: 'noon' }))).time).toBeNull();
  });
});
