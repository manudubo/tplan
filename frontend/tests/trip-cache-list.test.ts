// @vitest-environment node
// Dashboard list snapshot kept in the trip cache (new-user walkthrough, finding 1): one owner at a time, wiped with the rest.
import { describe, it, expect } from 'vitest';
import { createTripCache, MAX_TRIPS, type TripRecord, type TripStore } from '@/modules/tripCache';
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
const trip = (id: string): ApiTrip => ({ id, name: `Trip ${id}`, destinations: [] }) as unknown as ApiTrip;
function setup() {
  const store = memoryStore();
  let t = 1000;
  return { store, cache: createTripCache(store, () => (t += 10)) };
}

describe('dashboard list snapshot', () => {
  it('returns the owner list and nothing for anyone else', async () => {
    const { cache } = setup();
    await cache.saveList('u1', [trip('a'), trip('b')]);
    expect((await cache.loadList('u1'))?.trips.map((x) => x.id)).toEqual(['a', 'b']);
    expect(await cache.loadList('u2')).toBeNull();
    expect(await cache.loadList('')).toBeNull();
  });

  it('a user switch drops the previous owner list and trips, whichever kind is saved next', async () => {
    const { cache, store } = setup();
    await cache.saveList('u1', [trip('a')]);
    await cache.save('u1', trip('a'));
    await cache.saveList('u2', [trip('x')]);
    expect([...store.rows.values()].every((r) => r.sub === 'u2')).toBe(true);
    await cache.saveList('u1', [trip('a')]);
    await cache.save('u2', trip('x'));
    expect(await cache.loadList('u1')).toBeNull();
    expect([...store.rows.values()].every((r) => r.sub === 'u2')).toBe(true);
  });

  it('clear() (sign-out, session end) removes the list too', async () => {
    const { cache } = setup();
    await cache.saveList('u1', [trip('a')]);
    await cache.clear();
    expect(await cache.loadList('u1')).toBeNull();
  });

  it('does not count toward the trip limit nor break the single-owner lookup', async () => {
    const { cache } = setup();
    await cache.saveList('u1', [trip('a')]);
    for (let i = 0; i < MAX_TRIPS; i += 1) await cache.save('u1', trip(`t${i}`));
    expect(await cache.load('u1', 't0')).not.toBeNull();
    expect(await cache.loadList('u1')).not.toBeNull();
    expect((await cache.loadStored('t0'))?.sub).toBe('u1');
  });
});
