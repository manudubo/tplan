// @vitest-environment node
// Offline copy of the last viewed trips (OFFLINE-02): per-user, bounded, wiped on sign-out,
// and never throwing when storage is missing. Tested with an in-memory TripStore.
import { describe, it, expect } from 'vitest';
import {
  createTripCache,
  createIdbStore,
  isNetworkFailure,
  offlineBannerText,
  MAX_TRIPS,
  type TripRecord,
  type TripStore,
} from '@/modules/tripCache';
import type { ApiTrip } from '@/types';

function memoryStore(): TripStore & { rows: Map<string, TripRecord> } {
  const rows = new Map<string, TripRecord>();
  return {
    rows,
    async getAll() { return [...rows.values()].map((r) => structuredClone(r)); },
    async put(r) { rows.set(r.key, structuredClone(r)); },
    async remove(keys) { keys.forEach((k) => rows.delete(k)); },
    async clear() { rows.clear(); },
  };
}

const trip = (id: string): ApiTrip => ({ id, title: `Trip ${id}`, destinations: [] }) as unknown as ApiTrip;

function setup() {
  const store = memoryStore();
  let t = 1000;
  const cache = createTripCache(store, () => (t += 10));
  return { store, cache };
}

describe('trip cache', () => {
  it('stores and loads a trip for its user', async () => {
    const { cache } = setup();
    await cache.save('u1', trip('a'));
    const hit = await cache.load('u1', 'a');
    expect(hit?.trip.id).toBe('a');
    expect(hit?.savedAt).toBeGreaterThan(0);
    expect(await cache.load('u1', 'zzz')).toBeNull();
  });

  it('keeps only the last few trips, dropping the oldest', async () => {
    const { cache, store } = setup();
    for (const id of ['a', 'b', 'c', 'd']) await cache.save('u1', trip(id));
    expect(store.rows.size).toBe(MAX_TRIPS);
    expect(await cache.load('u1', 'a')).toBeNull();
    expect(await cache.load('u1', 'd')).not.toBeNull();
  });

  it('re-saving a trip refreshes it instead of evicting another', async () => {
    const { cache, store } = setup();
    for (const id of ['a', 'b', 'c']) await cache.save('u1', trip(id));
    await cache.save('u1', trip('a'));
    expect(store.rows.size).toBe(3);
    expect(await cache.load('u1', 'b')).not.toBeNull();
  });

  it('never serves or keeps another user\'s data after a user switch', async () => {
    const { cache, store } = setup();
    await cache.save('u1', trip('a'));
    expect(await cache.load('u2', 'a')).toBeNull();
    await cache.save('u2', trip('b'));
    expect([...store.rows.values()].every((r) => r.sub === 'u2')).toBe(true);
    expect(await cache.load('u1', 'a')).toBeNull();
  });

  it('loadStored answers only for a single owner and ignores unknown trips', async () => {
    const { cache, store } = setup();
    await cache.save('u1', trip('a'));
    expect((await cache.loadStored('a'))?.sub).toBe('u1');
    expect(await cache.loadStored('nope')).toBeNull();
    // Defence in depth: two owners in storage (should not happen) are ambiguous, so no answer.
    store.rows.set('u2/a', { key: 'u2/a', sub: 'u2', tripId: 'a', savedAt: 1, trip: trip('a') });
    expect(await cache.loadStored('a')).toBeNull();
  });

  it('clear wipes everything and forget drops one trip', async () => {
    const { cache, store } = setup();
    await cache.save('u1', trip('a'));
    await cache.save('u1', trip('b'));
    await cache.forget('u1', 'a');
    expect(await cache.load('u1', 'a')).toBeNull();
    await cache.clear();
    expect(store.rows.size).toBe(0);
  });

  it('ignores malformed records and refuses an empty user', async () => {
    const { cache, store } = setup();
    store.rows.set('x', { key: 'x', sub: 'u1', tripId: 'a', savedAt: 1, trip: trip('other') });
    expect(await cache.load('u1', 'a')).toBeNull();
    await cache.save('', trip('a'));
    expect(store.rows.size).toBe(1);
  });

  it('never throws when storage fails', async () => {
    const broken: TripStore = {
      getAll: () => Promise.reject(new Error('blocked')),
      put: () => Promise.reject(new Error('blocked')),
      remove: () => Promise.reject(new Error('blocked')),
      clear: () => Promise.reject(new Error('blocked')),
    };
    const cache = createTripCache(broken);
    await expect(cache.save('u1', trip('a'))).resolves.toBeUndefined();
    expect(await cache.load('u1', 'a')).toBeNull();
    expect(await cache.loadStored('a')).toBeNull();
    await expect(cache.forget('u1', 'a')).resolves.toBeUndefined();
    await expect(cache.clear()).resolves.toBeUndefined();
  });

  it('the IndexedDB store rejects (does not throw synchronously) when IndexedDB is missing', async () => {
    const store = createIdbStore(undefined);
    await expect(store.getAll()).rejects.toThrow();
    const cache = createTripCache(store);
    await expect(cache.save('u1', trip('a'))).resolves.toBeUndefined();
    expect(await cache.load('u1', 'a')).toBeNull();
  });
});

describe('helpers', () => {
  it('treats network errors and 5xx as a reason to show the copy, not 401/403/404', () => {
    expect(isNetworkFailure(new TypeError('Failed to fetch'))).toBe(true);
    expect(isNetworkFailure({ status: 503 })).toBe(true);
    for (const status of [401, 403, 404]) expect(isNetworkFailure({ status })).toBe(false);
  });

  it('banner is words only with the saved time', () => {
    const text = offlineBannerText(Date.UTC(2026, 1, 3, 9, 5), 'en-US');
    expect(text.startsWith('Offline: showing the copy saved at ')).toBe(true);
    expect(text).toMatch(/2026/);
    expect(text).not.toMatch(/[^\x20-\x7E]/);
  });
});
