// @vitest-environment node
// A place added from a search keeps the Google Maps search the editor built for "name, city" as its maps_url
// (views/cityView.ts). Renaming the place must move that link with the name, or "View on Maps" keeps searching the old
// name (found by e2e/demo-parity: "Kameyama Park" renamed to "Kameyama Park, Arashiyama" still opened "Kameyama Park,
// Kyoto"). A link the owner pasted is theirs and never changes.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { googleMapsPlaceUrl } from '@/modules/mapsLink';
import type { ApiTrip } from '@/types';

const KYOTO = { city: 'Kyoto', country: 'Japan' };
const built = (name: string, lat: number, lng: number): string => googleMapsPlaceUrl({ name, ...KYOTO, lat, lng })!;

const serverTrip = (bankLink: string | null, cities = 1): ApiTrip => ({
  id: '1', user_id: '1', name: 'Kansai', description: null, start_date: '2026-03-01', end_date: '2026-03-07',
  cover_image_url: null, is_public: false, public_slug: null, version: 3,
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-03-01', end_date: '2026-03-04', lat: 35.01, lng: 135.77,
    zoom_level: 12, order_index: 0, version: 3, days: [],
  }, ...(cities > 1 ? [{
    id: '6', trip_id: '1', city_name: 'Osaka', country: 'Japan', start_date: '2026-03-05', end_date: '2026-03-07', lat: 34.69, lng: 135.5,
    zoom_level: 12, order_index: 1, version: 3, days: [],
  }] : [])],
  bank: [{ id: 30, version: 2, name: 'Nanzen-ji', lat: '35.0110', lng: '135.7940', notes: null, maps_url: bankLink }],
} as unknown as ApiTrip);

function setup(trip: ApiTrip) {
  let n = 100;
  const api = {
    createDay: vi.fn(async () => ({ id: n++, version: 1, order_version: 1 })),
    createActivity: vi.fn(async () => ({ id: n++, version: 1 })),
    updateActivity: vi.fn(async (..._a: unknown[]) => ({ version: 2 })),
    updateBankPlace: vi.fn(async (_t: unknown, _b: unknown, _d: unknown, v?: number) => ({ id: 30, version: (v ?? 1) + 1 })),
  };
  const queue = new SaveQueue({ retryDelaysMs: [] });
  const store = new EditorStore(trip, api as unknown as EditorApi, queue, { debounceMs: 10, undoMs: 10 });
  return { store, queue, api };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('renaming a place moves the Maps link the editor built for it', () => {
  it('a place on a day: the built link follows the new name, in the store and in the PATCH', async () => {
    const { store, queue, api } = setup(serverTrip(null));
    const dest = store.trip.destinations[0]!;
    const act = store.addActivity(dest._key, '2026-03-02', { name: 'Kameyama Park', lat: 35.0152, lng: 135.6763, maps_url: built('Kameyama Park', 35.0152, 135.6763) })!;
    await queue.idle();
    store.patchActivity(act._key, { name: 'Kameyama Park, Arashiyama' });
    const expected = built('Kameyama Park, Arashiyama', 35.0152, 135.6763);
    expect(act.maps_url).toBe(expected);
    await vi.advanceTimersByTimeAsync(50);
    await queue.idle();
    expect(api.updateActivity.mock.calls.at(-1)![4]).toEqual({ name: 'Kameyama Park, Arashiyama', maps_url: expected });
  });

  it('a link the owner pasted stays as it is', async () => {
    const { store, queue, api } = setup(serverTrip(null));
    const dest = store.trip.destinations[0]!;
    const pasted = 'https://www.google.com/maps/place/Kameyama+Park/@35.0152,135.6763,17z';
    const act = store.addActivity(dest._key, '2026-03-02', { name: 'Kameyama Park', lat: 35.0152, lng: 135.6763, maps_url: pasted })!;
    await queue.idle();
    store.patchActivity(act._key, { name: 'Kameyama Park, Arashiyama' });
    expect(act.maps_url).toBe(pasted);
    await vi.advanceTimersByTimeAsync(50);
    await queue.idle();
    expect(api.updateActivity.mock.calls.at(-1)![4]).toEqual({ name: 'Kameyama Park, Arashiyama' });
  });

  it('a patch that sets the link itself wins', async () => {
    const { store, queue } = setup(serverTrip(null));
    const dest = store.trip.destinations[0]!;
    const act = store.addActivity(dest._key, '2026-03-02', { name: 'A', lat: 35, lng: 135, maps_url: built('A', 35, 135) })!;
    await queue.idle();
    store.patchActivity(act._key, { name: 'B', maps_url: null });
    expect(act.maps_url).toBeNull();
  });

  it('an idea of a one-city trip: the built link follows the rename too', async () => {
    const link = built('Nanzen-ji', 35.011, 135.794);
    const { store, queue, api } = setup(serverTrip(link));
    const idea = store.trip.bank[0]!;
    expect(store.patchBankPlace(idea._key, { name: 'Nanzen-ji temple' })).toBe(true);
    const expected = built('Nanzen-ji temple', 35.011, 135.794);
    expect(idea.maps_url).toBe(expected);
    await queue.idle();
    expect(api.updateBankPlace).toHaveBeenCalledWith('1', '30', { name: 'Nanzen-ji temple', maps_url: expected }, 2);
  });

  it('an idea with a pasted link keeps it', async () => {
    const pasted = 'https://maps.app.goo.gl/abc';
    const { store, queue, api } = setup(serverTrip(pasted, 2));
    const idea = store.trip.bank[0]!;
    store.patchBankPlace(idea._key, { name: 'Nanzen-ji temple' });
    expect(idea.maps_url).toBe(pasted);
    await queue.idle();
    expect(api.updateBankPlace).toHaveBeenCalledWith('1', '30', { name: 'Nanzen-ji temple' }, 2);
  });
});
