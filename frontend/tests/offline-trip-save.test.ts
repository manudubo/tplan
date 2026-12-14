// @vitest-environment node
// "Save for the trip" (WP-10): what is fetched, in which order, what is stored, what a failure leaves behind.
import { describe, it, expect, vi } from 'vitest';
import { saveForTrip, refreshSavedTrip, SaveError, classifySaveError, SAVE_STEPS, type SaveDeps } from '@/modules/offlineTrip/save';
import { createSavedStore, SavedStoreError, type SavedPort, type SavedTrip } from '@/modules/offlineTrip/store';
import { ApiError } from '@/api/client';
import type { ApiTrip } from '@/types';

function memoryPort(): SavedPort & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  return {
    rows,
    async getAll() { return [...rows.values()].map((r) => structuredClone(r)); },
    async put(record) { rows.set(record.key, structuredClone(record)); },
    async remove(keys) { keys.forEach((k) => rows.delete(k)); },
  };
}

const forecast = { daily: { time: ['2027-03-01', '2027-03-02'], weather_code: [1, 2], temperature_2m_max: [12, 13], temperature_2m_min: [3, 4] } };

const trip = (): ApiTrip =>
  ({
    id: '11',
    name: 'Japan',
    destinations: [
      { id: 'd1', city_name: 'Tokyo', lat: 35.68, lng: 139.69, start_date: '2027-03-01', end_date: '2027-03-04', days: [] },
      { id: 'd2', city_name: 'Kyoto', lat: 35.01, lng: 135.77, start_date: '2027-03-04', end_date: '2027-03-07', days: [] },
      { id: 'd3', city_name: 'Somewhere', lat: null, lng: null, start_date: null, end_date: null, days: [] },
    ],
  }) as unknown as ApiTrip;

function deps(over: Partial<SaveDeps> = {}): SaveDeps & { port: ReturnType<typeof memoryPort>; calls: string[] } {
  const port = memoryPort();
  const calls: string[] = [];
  return {
    port,
    calls,
    store: createSavedStore(port),
    fetchTrip: vi.fn(async () => { calls.push('trip'); return trip(); }),
    fetchBudget: vi.fn(async () => { calls.push('budget'); return { base_currency: 'EUR', rates: [{ currency: 'JPY', rate_e8: 650000, as_of: '2027-02-01' }] }; }),
    fetchForecast: vi.fn(async () => { calls.push('forecast'); return forecast; }),
    askFiles: vi.fn(async () => { calls.push('files'); return { ok: true, total: 40, fetched: 40, failed: 0, bytes: 150_000 }; }),
    now: () => 1_700_000_000_000,
    isOnline: () => true,
    ...over,
  };
}

describe('saveForTrip', () => {
  it('saves the itinerary, the rates, a forecast per located stop and the worker files, in that order', async () => {
    const d = deps();
    const steps: string[] = [];
    const record = await saveForTrip({ sub: 'u1', tripId: '11', onStep: (s, n, total) => steps.push(`${s}:${n}/${total}`) }, d);
    expect(steps).toEqual(['trip:1/4', 'rates:2/4', 'weather:3/4', 'files:4/4']);
    expect(SAVE_STEPS).toEqual(['trip', 'rates', 'weather', 'files']);
    expect(d.calls.filter((c) => c === 'forecast')).toHaveLength(2); // the third stop has no location
    expect(record).toMatchObject({ key: 'u1/11', sub: 'u1', tripId: '11', savedAt: 1_700_000_000_000, savedByUser: 1_700_000_000_000 });
    expect(record.budget).toMatchObject({ baseCurrency: 'EUR', rates: [{ currency: 'JPY' }] });
    expect(Object.keys(record.weather).sort()).toEqual(['d1', 'd2']);
    expect(record.weather['d1']).toMatchObject({ lat: 35.68, lng: 139.69, fetchedAt: 1_700_000_000_000 });
    expect(record.files).toMatchObject({ count: 40, bytes: 150_000 });
    expect(record.dataBytes).toBeGreaterThan(100);
    expect((await d.store.get('u1', '11'))?.trip.name).toBe('Japan');
  });

  it('writes nothing until the itinerary arrived, and nothing on a failed itinerary', async () => {
    const d = deps({ fetchTrip: vi.fn(async () => { throw new ApiError(503, 'unavailable'); }) });
    await expect(saveForTrip({ sub: 'u1', tripId: '11' }, d)).rejects.toMatchObject({ kind: 'server' });
    expect(d.port.rows.size).toBe(0);
    expect(d.fetchBudget).not.toHaveBeenCalled();
  });

  it('a failed save leaves the previous copy untouched', async () => {
    const d = deps();
    await saveForTrip({ sub: 'u1', tripId: '11' }, d);
    const before = structuredClone([...d.port.rows.values()]);
    const failing = { ...d, now: () => 9, fetchTrip: vi.fn(async () => { throw new TypeError('network'); }) };
    await expect(saveForTrip({ sub: 'u1', tripId: '11' }, failing)).rejects.toBeInstanceOf(SaveError);
    expect([...d.port.rows.values()]).toEqual(before);
  });

  it('rates the account may not read (not the owner) are not an error: the copy just has none', async () => {
    const d = deps({ fetchBudget: vi.fn(async () => { throw new ApiError(403, 'forbidden'); }) });
    const record = await saveForTrip({ sub: 'u1', tripId: '11' }, d);
    expect(record.budget).toBeNull();
  });

  it('an unreachable weather service or an unusable answer is not an error either', async () => {
    const d = deps({ fetchForecast: vi.fn(async () => null) });
    expect((await saveForTrip({ sub: 'u1', tripId: '11' }, d)).weather).toEqual({});
    const bad = deps({ fetchForecast: vi.fn(async () => ({ nope: true })) });
    expect((await saveForTrip({ sub: 'u1', tripId: '11' }, bad)).weather).toEqual({});
  });

  it('no worker (or a worker that could not cache everything) is saved honestly as "no app files"', async () => {
    expect((await saveForTrip({ sub: 'u1', tripId: '11' }, deps({ askFiles: async () => null }))).files).toBeNull();
    const partial = deps({ askFiles: async () => ({ ok: false, total: 40, fetched: 30, failed: 10, bytes: 1 }) });
    expect((await saveForTrip({ sub: 'u1', tripId: '11' }, partial)).files).toBeNull();
  });

  it('offline: says so before any request', async () => {
    const d = deps({ isOnline: () => false });
    await expect(saveForTrip({ sub: 'u1', tripId: '11' }, d)).rejects.toMatchObject({ kind: 'offline' });
    expect(d.fetchTrip).not.toHaveBeenCalled();
  });

  it('a full or blocked store is named, not generic', async () => {
    const full = deps();
    full.store.put = async () => { throw new SavedStoreError('quota', 'full'); };
    await expect(saveForTrip({ sub: 'u1', tripId: '11' }, full)).rejects.toMatchObject({ kind: 'quota' });
    const blocked = deps();
    blocked.store.put = async () => { throw new SavedStoreError('unavailable', 'blocked'); };
    await expect(saveForTrip({ sub: 'u1', tripId: '11' }, blocked)).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('never asks for more than three forecasts at a time', async () => {
    const big = { ...trip(), destinations: Array.from({ length: 9 }, (_, i) => ({ id: `d${i}`, lat: 35 + i / 10, lng: 139, start_date: null, end_date: null, days: [] })) } as unknown as ApiTrip;
    let live = 0;
    let peak = 0;
    const d = deps({
      fetchTrip: async () => big,
      fetchForecast: async () => {
        live++;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 5));
        live--;
        return forecast;
      },
    });
    const record = await saveForTrip({ sub: 'u1', tripId: '11' }, d);
    expect(Object.keys(record.weather)).toHaveLength(9);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it('stores no token: the record holds the trip, rates and forecasts only', async () => {
    const d = deps();
    const record = await saveForTrip({ sub: 'u1', tripId: '11' }, d);
    expect(Object.keys(record).sort()).toEqual(['budget', 'dataBytes', 'files', 'key', 'savedAt', 'savedByUser', 'sub', 'trip', 'tripId', 'v', 'weather']);
  });
});

describe('classifySaveError', () => {
  it('turns what failed into what the person can do', () => {
    expect(classifySaveError(new ApiError(401, 'unauthorized'), true).kind).toBe('session');
    expect(classifySaveError(new ApiError(500, 'x'), true).kind).toBe('server');
    expect(classifySaveError(new ApiError(429, 'x'), true).kind).toBe('server');
    expect(classifySaveError(new ApiError(404, 'x'), true).kind).toBe('failed');
    expect(classifySaveError(new TypeError('Failed to fetch'), true).kind).toBe('server');
    expect(classifySaveError(new TypeError('Failed to fetch'), false).kind).toBe('offline');
  });
});

describe('refreshSavedTrip', () => {
  const base = (): SavedTrip => ({ key: 'u1/11', sub: 'u1', tripId: '11', v: 1, savedAt: 1, savedByUser: 1, trip: trip(), budget: null, weather: {}, files: null, dataBytes: 1 });

  it('brings a saved copy up to date and keeps its rates, forecasts and the person\'s own save time', async () => {
    const port = memoryPort();
    const store = createSavedStore(port);
    await store.put({ ...base(), budget: { baseCurrency: 'EUR', rates: [], fetchedAt: 1 } });
    const fresh = { ...trip(), name: 'Japan renamed' } as ApiTrip;
    const out = await refreshSavedTrip('u1', fresh, { store, now: () => 500 });
    expect(out).toMatchObject({ savedAt: 500, savedByUser: 1 });
    expect((await store.get('u1', '11'))?.trip.name).toBe('Japan renamed');
    expect((await store.get('u1', '11'))?.budget?.baseCurrency).toBe('EUR');
  });

  it('creates nothing for a trip the person did not save', async () => {
    const port = memoryPort();
    expect(await refreshSavedTrip('u1', trip(), { store: createSavedStore(port), now: () => 1 })).toBeNull();
    expect(port.rows.size).toBe(0);
  });
});
