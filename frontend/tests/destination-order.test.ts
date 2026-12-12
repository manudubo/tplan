// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { sortDestinationsChronologically, isUndatedDestination } from '@/modules/destinationOrder';
import { apiTripToCityData, apiTripToItinerary } from '@/modules/tripAdapter';
import { buildTripStops } from '@/modules/tripView';
import { buildTripEntries } from '@/modules/tripEntries';
import { sortDestinationsChronologically as editorSort } from '@/pages/trip-edit/model';
import type { ApiTrip } from '@/types';

const dest = (id: number, city: string, start: string | null, end: string | null, order: number) => ({
  id, trip_id: 1, city_name: city, country: 'Argentina', start_date: start, end_date: end, lat: -34, lng: -58,
  zoom_level: 12, order_index: order, days: [], hotel: null,
});
// Stored CABA(0), Mendoza(1), Bariloche(2), Later(3, undated) although the dates run Mendoza, Bariloche, CABA.
const argentina = (): ApiTrip => ({
  id: 1, user_id: 1, name: 'Argentina', description: null, start_date: '2026-10-18', end_date: '2026-11-30',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [dest(1, 'CABA', '2026-10-22', '2026-10-24', 0), dest(2, 'Mendoza', '2026-10-18', '2026-10-20', 1),
    dest(4, 'Later', null, null, 3), dest(3, 'Bariloche', '2026-10-20', '2026-10-22', 2)],
} as unknown as ApiTrip);
const ORDER = ['Mendoza', 'Bariloche', 'CABA', 'Later'];

describe('one chronological order for the editor and the viewers', () => {
  it('the editor re-exports the shared function', () => {
    expect(editorSort).toBe(sortDestinationsChronologically);
  });

  it('orders by arrival, departure, undated last, order_index on ties; never mutates', () => {
    const list = [dest(1, 'U', null, null, 0), dest(2, 'B', '2026-05-02', '2026-05-03', 1), dest(3, 'A2', '2026-05-01', '2026-05-04', 2), dest(4, 'A1', '2026-05-01', '2026-05-02', 3), dest(5, 'S', '2026-05-01', '2026-05-02', 1)];
    expect(sortDestinationsChronologically(list).map((d) => d.city_name)).toEqual(['S', 'A1', 'A2', 'B', 'U']);
    expect(list[0]!.city_name).toBe('U');
  });

  it('a stop with only one date sorts by it; undated needs both dates missing', () => {
    expect(sortDestinationsChronologically([dest(1, 'x', null, '2026-05-09', 0), dest(2, 'y', '2026-05-01', null, 1)]).map((d) => d.city_name)).toEqual(['y', 'x']);
    expect(isUndatedDestination({ start_date: null, end_date: '2026-05-09' })).toBe(false);
    expect(isUndatedDestination({ start_date: null, end_date: null })).toBe(true);
  });

  it('35 stops stored in a scrambled order come out in date order', () => {
    const many = Array.from({ length: 35 }, (_, i) => {
      const k = (i * 17) % 35;
      return dest(i, `C${i}`, `2026-${k < 28 ? '01' : '02'}-${String(1 + (k % 28)).padStart(2, '0')}`, null, i);
    });
    const sorted = sortDestinationsChronologically(many).map((d) => d.start_date!);
    expect(sorted).toEqual([...sorted].sort());
    expect(new Set(sorted).size).toBe(35);
  });

  it('the viewers list the Argentina trip by date: adapter, stops, search entries', () => {
    expect(apiTripToCityData(argentina()).map((c) => c.name)).toEqual(ORDER);
    // (a record iterates integer-like keys numerically, so the check uses non-numeric ids)
    const t = argentina();
    t.destinations = t.destinations.map((d) => ({ ...d, id: `d${d.id}` })) as unknown as ApiTrip['destinations'];
    expect(Object.values(apiTripToItinerary(t)).map((c) => c.name)).toEqual(ORDER);
    expect(buildTripStops(argentina()).map((s) => s.name)).toEqual(ORDER);
    const cities = buildTripEntries(argentina()).filter((e) => e.type === 'city').map((e) => e.city);
    expect(cities.slice(0, 4)).toEqual(ORDER);
  });

  it('a list row (route summary only) is ordered the same way', () => {
    const t = { id: 2, name: 'R', start_date: null, end_date: null, route: [
      { city_name: 'CABA', lat: 1, lng: 1, order_index: 0, start_date: '2026-10-22', end_date: '2026-10-24' },
      { city_name: 'Mendoza', lat: 1, lng: 1, order_index: 1, start_date: '2026-10-18', end_date: '2026-10-20' },
    ] } as unknown as ApiTrip;
    expect(buildTripStops(t).map((s) => s.name)).toEqual(['Mendoza', 'CABA']);
  });

  it('no viewer sorts destinations by order_index on its own', () => {
    for (const f of ['pages/tripDetail.ts', 'modules/tripView.ts', 'modules/tripEntries.ts']) {
      const src = readFileSync(join(__dirname, '../src', f), 'utf8');
      expect(src, f).not.toMatch(/\.sort\(\(a, b\) => a\.order_index - b\.order_index\)/);
      expect(src, f).toContain('sortDestinationsChronologically');
    }
  });
});
