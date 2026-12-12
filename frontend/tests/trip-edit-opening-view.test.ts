// Audit 2026-12-12 UX-03: an existing trip opened with no place in the address (`trip-edit.html?tripId=N`, the dashboard's and
// the trip page's Edit) starts where it is being worked on, not always on the Route. The rule is in openingView.ts; the second
// block mounts the real editor on the real trip-edit.html body and reads where it landed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { openingView, stopForDate } from '@/pages/trip-edit/openingView';
import { normalizeTrip } from '@/pages/trip-edit/model';
import { mountEditor, type EditorDeps } from '@/pages/trip-edit/app';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { LAST_DAY_KEY_PREFIX } from '@/pages/trip-edit/lastDay';
import type { ApiTrip, ApiDestination } from '@/types';

const dest = (id: string, city: string, start: string | null, end: string | null, days: ApiDestination['days'] = []): ApiDestination => ({
  id, trip_id: '7', city_name: city, country: 'Japan', start_date: start, end_date: end, lat: 35, lng: 135, zoom_level: 12,
  order_index: 0, days, hotel: null,
} as unknown as ApiDestination);

const trip = (destinations: ApiDestination[]): ApiTrip => ({
  id: '7', user_id: '1', name: 'Japan', description: null, start_date: '2027-03-01', end_date: '2027-03-10',
  cover_image_url: null, is_public: false, public_slug: null, destinations, transits: [],
} as unknown as ApiTrip);

const place = { id: 'a1', name: 'Fushimi Inari', lat: 35, lng: 135, order_index: 0 };
const TOKYO = dest('11', 'Tokyo', '2027-03-01', '2027-03-04');
// Kyoto starts the day Tokyo ends (a changeover day) and has a place on 2027-03-06.
const KYOTO = dest('12', 'Kyoto', '2027-03-04', '2027-03-08', [{ id: 'd1', destination_id: '12', date: '2027-03-06', label: null, color_hex: null, order_index: 0, activities: [place] } as never]);
const OSAKA = dest('13', 'Osaka', '2027-03-08', '2027-03-10');
const keyOf = (t: ReturnType<typeof normalizeTrip>, id: string): string => t.destinations.find((d) => d.id === id)!._key;

describe('openingView (the rule)', () => {
  const three = normalizeTrip(trip([TOKYO, KYOTO, OSAKA]));

  it('several stops and nothing to go by: the Route', () => {
    expect(openingView(three, { lastDay: null })).toEqual({ step: 'route' });
  });

  it('no stop: the Route ("Where to first?")', () => {
    expect(openingView(normalizeTrip(trip([])), { lastDay: null })).toEqual({ step: 'route' });
  });

  it('one stop: that city, on its own day rule', () => {
    const one = normalizeTrip(trip([KYOTO]));
    expect(openingView(one, { lastDay: null })).toEqual({ step: 'city', destKey: keyOf(one, '12'), date: null });
  });

  it('the day last edited on this device wins: its city, that day', () => {
    expect(openingView(three, { lastDay: '2027-03-09' })).toEqual({ step: 'city', destKey: keyOf(three, '13'), date: '2027-03-09' });
  });

  it('a remembered day that is no stop\'s day any more is ignored', () => {
    expect(openingView(three, { lastDay: '2027-05-01' })).toEqual({ step: 'route' });
  });


  it('a changeover day goes to the city you arrive in, unless only the earlier one has places that day', () => {
    expect(stopForDate(three, '2027-03-04')).toEqual({ destKey: keyOf(three, '12'), date: '2027-03-04' });
    const busyTokyo = normalizeTrip(trip([
      dest('11', 'Tokyo', '2027-03-01', '2027-03-04', [{ id: 'd9', destination_id: '11', date: '2027-03-04', label: null, color_hex: null, order_index: 0, activities: [place] } as never]),
      KYOTO,
    ]));
    expect(stopForDate(busyTokyo, '2027-03-04')).toEqual({ destKey: keyOf(busyTokyo, '11'), date: '2027-03-04' });
  });
});

const BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'trip-edit.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

function deps(t: ApiTrip): EditorDeps {
  const noop = vi.fn(async () => ({}));
  return {
    api: new Proxy({}, { get: () => noop }) as unknown as EditorDeps['api'],
    fetchTrip: vi.fn(async () => t),
    makeTrip: vi.fn(async () => t),
    createSearch: () => new PlaceSearch({ search: async () => [] }),
  };
}

describe('the editor opens an existing trip where it is being worked on', () => {
  let app: ReturnType<typeof mountEditor> | null = null;
  beforeEach(() => {
    document.body.innerHTML = BODY;
    window.localStorage.clear();
  });
  afterEach(() => { app?.dispose(); app = null; document.body.innerHTML = ''; });

  it('a trip of one city opens on that city (no route of one stop)', () => {
    window.history.replaceState(null, '', '/PruebaMapJapan/trip-edit.html?tripId=7');
    app = mountEditor({ trip: trip([KYOTO]) }, deps(trip([KYOTO])));
    expect(window.location.hash).toBe('#city/12');
    expect(document.getElementById('city-title')).not.toBeNull();
  });

  it('the day last edited here opens that city on that day', () => {
    window.localStorage.setItem(`${LAST_DAY_KEY_PREFIX}7`, '2027-03-09');
    window.history.replaceState(null, '', '/PruebaMapJapan/trip-edit.html?tripId=7');
    app = mountEditor({ trip: trip([TOKYO, KYOTO, OSAKA]) }, deps(trip([TOKYO, KYOTO, OSAKA])));
    expect(window.location.hash).toBe('#city/13/2027-03-09');
  });

  it('an address that names a place is never overridden', () => {
    window.localStorage.setItem(`${LAST_DAY_KEY_PREFIX}7`, '2027-03-09');
    window.history.replaceState(null, '', '/PruebaMapJapan/trip-edit.html?tripId=7#route');
    app = mountEditor({ trip: trip([KYOTO]) }, deps(trip([KYOTO])));
    expect(window.location.hash).toBe('#route');
    expect(document.getElementById('city-title')).toBeNull();
  });
});
