// @vitest-environment node
// The place bank in the editor's store (docs/design/PLACE-BANK.md, migration 0039): ideas without a day are optimistic,
// go through the save queue and the outbox on this device with their Idempotency-Key and If-Match, and come back after a
// reload; "Repartir en los días" plans a nearest-neighbour path cut into balanced runs (modules/placeBank.ts).
import { describe, it, expect, vi } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { createMemoryOutboxPort, createOutbox, isOutboxEntry, outboxScope, versionRow, type OutboxEntry } from '@/pages/trip-edit/outbox';
import { planDistribution, runSizes, visitOrder } from '@/modules/placeBank';
import { isPlaceBankEnabled } from '@/modules/placeBankFlag';
import { quotaText } from '@/modules/serverIssues';
import type { ApiTrip } from '@/types';

const SCOPE = outboxScope('sub-1', '1');

/** One city (5) with one day (7) holding one place (9); the bank holds the idea 30 at version 2. */
const serverTrip = (over: { bank?: unknown[] } = {}): ApiTrip => ({
  id: '1', user_id: '1', name: 'Kyoto', description: null, start_date: '2026-03-01', end_date: '2026-03-05',
  cover_image_url: null, is_public: false, public_slug: null, version: 3,
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-03-01', end_date: '2026-03-05', lat: 35.01, lng: 135.77,
    zoom_level: 12, order_index: 0, version: 3,
    days: [{
      id: '7', destination_id: '5', date: '2026-03-01', label: null, color_hex: '#ff3b30', order_index: 0, version: 3, order_version: 3,
      activities: [{ id: '9', name: 'Kinkaku-ji', lat: null, lng: null, notes: null, time: null, maps_url: null, is_optional: false, is_generic: false, order_index: 0, version: 3 }],
    }],
  }],
  bank: over.bank ?? [{ id: 30, version: 2, name: 'Nanzen-ji', lat: '35.0110', lng: '135.7940', notes: null, maps_url: null }],
} as unknown as ApiTrip);

function fakeApi() {
  let n = 100;
  return {
    createDay: vi.fn(async () => ({ id: n++, version: 1, order_version: 1 })),
    createActivity: vi.fn(async () => ({ id: n++, version: 1 })),
    createBankPlace: vi.fn(async (..._a: unknown[]) => ({ id: n++, version: 1 })),
    deleteBankPlace: vi.fn(async (..._a: unknown[]) => undefined),
    scheduleBankPlace: vi.fn(async (..._a: unknown[]) => ({ id: n++, version: 1, order_index: 1 })),
  };
}
type Api = ReturnType<typeof fakeApi>;

function open(port: ReturnType<typeof createMemoryOutboxPort>, trip: ApiTrip, online: boolean, api: Api = fakeApi()) {
  const queue = new SaveQueue({ retryDelaysMs: [0], isOnline: () => online });
  const store = new EditorStore(trip, api as unknown as EditorApi, queue, { debounceMs: 1, undoMs: 1 });
  const outbox = createOutbox(port, SCOPE);
  store.attachOutbox(outbox);
  return { store, queue, api, outbox };
}
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 5)); };
const entries = (port: ReturnType<typeof createMemoryOutboxPort>): OutboxEntry[] => [...port.rows.values()].sort((a, b) => a.seq - b.seq);
async function reload(port: ReturnType<typeof createMemoryOutboxPort>, trip: ApiTrip, api: Api = fakeApi()) {
  const page = open(port, trip, true, api);
  page.queue.hold();
  const left = await page.outbox.load();
  const res = page.store.replayOutbox(left);
  page.queue.release();
  await page.queue.idle();
  await settle();
  return { ...page, res };
}
const kyoto = (store: EditorStore): string => store.trip.destinations[0]!._key;

describe('ideas in the store', () => {
  it('the trip read carries its bank; an older backend sends none and the bank is empty', () => {
    const { store } = open(createMemoryOutboxPort(), serverTrip(), false);
    expect(store.trip.bank.map((b) => [b.id, b.name, b.version])).toEqual([['30', 'Nanzen-ji', 2]]);
    const older = { ...serverTrip() } as Partial<ApiTrip>;
    delete older.bank;
    expect(open(createMemoryOutboxPort(), older as ApiTrip, false).store.trip.bank).toEqual([]);
  });

  it('an idea shows at once, its create is kept on the device with its key and sent with it', async () => {
    const port = createMemoryOutboxPort();
    const { store, queue, api } = open(port, serverTrip({ bank: [] }), true);
    const idea = store.addBankPlace({ name: 'Gion', lat: 35.0037, lng: 135.7788 });
    expect(store.trip.bank.map((b) => b.name)).toEqual(['Gion']);
    await queue.idle();
    expect(api.createBankPlace).toHaveBeenCalledWith('1', { name: 'Gion', lat: 35.0037, lng: 135.7788, notes: null, maps_url: null }, { idempotencyKey: expect.any(String) });
    expect(idea.id).toBe('100');
    await settle();
    expect(entries(port)).toEqual([]);
  });

  it('offline: the create waits on the device and a reload sends it with the same key, once', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, serverTrip({ bank: [] }), false);
    first.store.addBankPlace({ name: 'Gion' });
    await settle();
    const [kept] = entries(port);
    expect(kept!.intent).toMatchObject({ kind: 'bank.create', ref: expect.stringMatching(/^n:/), body: { name: 'Gion' } });
    const idem = (kept!.intent as { idem: string }).idem;

    const page = await reload(port, serverTrip({ bank: [] }));
    expect(page.store.trip.bank.map((b) => b.name)).toEqual(['Gion']);
    expect(page.api.createBankPlace).toHaveBeenCalledTimes(1);
    expect(page.api.createBankPlace.mock.calls[0]![2]).toEqual({ idempotencyKey: idem });
    expect(entries(port)).toEqual([]);
  });

  it('removing an idea whose create never left takes the create back: nothing reaches the server', async () => {
    const port = createMemoryOutboxPort();
    const { store, queue, api } = open(port, serverTrip({ bank: [] }), false);
    const idea = store.addBankPlace({ name: 'Gion' });
    expect(store.removeBankPlace(idea._key)).toBe(true);
    store.commitDelete();
    await queue.idle();
    await settle();
    expect(store.trip.bank).toEqual([]);
    expect(api.createBankPlace).not.toHaveBeenCalled();
    expect(api.deleteBankPlace).not.toHaveBeenCalled();
    expect(entries(port)).toEqual([]);
  });

  it('removing a saved idea sends DELETE with its version as If-Match, after the undo window; Undo puts it back', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), serverTrip(), true);
    const key = store.trip.bank[0]!._key;
    store.removeBankPlace(key);
    expect(store.trip.bank).toEqual([]);
    expect(store.undoDelete()).toBe(true);
    expect(store.trip.bank.map((b) => b.name)).toEqual(['Nanzen-ji']);
    store.removeBankPlace(key);
    store.commitDelete();
    await queue.idle();
    expect(api.deleteBankPlace).toHaveBeenCalledWith('1', '30', 2);
  });

  it('moving an idea to a day: it leaves the bank and is the last place of the day at once; one call with If-Match and a key', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), serverTrip(), true);
    const act = store.scheduleBankPlace(store.trip.bank[0]!._key, kyoto(store), '2026-03-01');
    expect(act).not.toBeNull();
    expect(store.trip.bank).toEqual([]);
    expect(store.trip.destinations[0]!.days[0]!.activities.map((a) => a.name)).toEqual(['Kinkaku-ji', 'Nanzen-ji']);
    await queue.idle();
    expect(api.scheduleBankPlace).toHaveBeenCalledWith('1', '30', 7, { version: 2, idempotencyKey: expect.any(String) });
    expect(act!.id).toBe('100');
  });

  it('to a day the city has no row for yet: the day is created first, then the schedule names its new id', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), serverTrip(), true);
    store.scheduleBankPlace(store.trip.bank[0]!._key, kyoto(store), '2026-03-03');
    await queue.idle();
    expect(api.createDay).toHaveBeenCalledTimes(1);
    expect(api.scheduleBankPlace).toHaveBeenCalledWith('1', '30', 100, expect.objectContaining({ version: 2 }));
  });

  it('a refused move (somebody else changed the idea: 409) puts the idea back in the bank and takes the place off the day', async () => {
    const api = fakeApi();
    api.scheduleBankPlace.mockRejectedValueOnce(Object.assign(new Error('stale'), { status: 409, code: 'stale_trip' }));
    const { store, queue } = open(createMemoryOutboxPort(), serverTrip(), true, api);
    store.scheduleBankPlace(store.trip.bank[0]!._key, kyoto(store), '2026-03-01');
    await queue.idle();
    expect(store.trip.bank.map((b) => b.name)).toEqual(['Nanzen-ji']);
    expect(store.trip.destinations[0]!.days[0]!.activities.map((a) => a.name)).toEqual(['Kinkaku-ji']);
  });

  it('offline: the move waits on the device with the idea version it was made on and goes again after a reload with the same key', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, serverTrip(), false);
    first.store.scheduleBankPlace(first.store.trip.bank[0]!._key, kyoto(first.store), '2026-03-01');
    await settle();
    const [kept] = entries(port);
    expect(kept!.intent).toEqual({ kind: 'bank.schedule', ref: 'b#30', dayRef: 'd#7', idem: expect.any(String), version: 2 });

    const page = await reload(port, serverTrip());
    expect(page.store.trip.bank).toEqual([]);
    expect(page.store.trip.destinations[0]!.days[0]!.activities.map((a) => a.name)).toEqual(['Kinkaku-ji', 'Nanzen-ji']);
    expect(page.api.scheduleBankPlace).toHaveBeenCalledWith('1', '30', 7, { version: 2, idempotencyKey: (kept!.intent as { idem: string }).idem });
    expect(entries(port)).toEqual([]);
  });

  it('a stored remove of an idea that is already gone sends nothing', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, serverTrip(), false);
    first.store.removeBankPlace(first.store.trip.bank[0]!._key);
    first.store.commitDelete();
    await settle();
    expect(entries(port)[0]!.intent).toEqual({ kind: 'bank.delete', ref: 'b#30', version: 2 });
    const page = await reload(port, serverTrip({ bank: [] }));
    expect(page.api.deleteBankPlace).not.toHaveBeenCalled();
    expect(entries(port)).toEqual([]);
  });

  it('the outbox knows the three kinds; delete and move carry the idea version', () => {
    for (const intent of [
      { kind: 'bank.create', ref: 'n:k', idem: 'k', body: { name: 'x' } },
      { kind: 'bank.delete', ref: 'b#3', version: 1 },
      { kind: 'bank.schedule', ref: 'b#3', dayRef: 'd#7', idem: 'k', version: 1 },
    ] as const) {
      expect(isOutboxEntry({ v: 1, id: 'e', scope: SCOPE, seq: 1, createdAt: 1, label: 'x', intent })).toBe(true);
    }
    expect(versionRow({ kind: 'bank.delete', ref: 'b#3' })).toBe('b#3');
    expect(versionRow({ kind: 'bank.schedule', ref: 'b#3', dayRef: 'd#7', idem: 'k' })).toBe('b#3');
    expect(versionRow({ kind: 'bank.create', ref: 'n:k', idem: 'k', body: {} })).toBeNull();
  });
});

describe('Repartir en los días (modules/placeBank.ts)', () => {
  const at = (key: string, lat: number | null, lng: number | null) => ({ key, lat, lng });

  it('runs are balanced by count: they differ by one at most, the first days take the extra ones', () => {
    expect(runSizes(15, 5)).toEqual([3, 3, 3, 3, 3]);
    expect(runSizes(7, 3)).toEqual([3, 2, 2]);
    expect(runSizes(2, 4)).toEqual([1, 1, 0, 0]);
    expect(runSizes(3, 0)).toEqual([]);
  });

  it('walks the nearest place next, from the city centre; places without a position go last in their order', () => {
    const ideas = [at('far', 35.1, 135.9), at('none', null, null), at('near', 35.011, 135.771), at('mid', 35.05, 135.8)];
    expect(visitOrder(ideas, { lat: 35.01, lng: 135.77 }).map((i) => i.key)).toEqual(['near', 'mid', 'far', 'none']);
  });

  it('places close to each other share a day', () => {
    const east = [at('e1', 35.0, 135.80), at('e2', 35.0, 135.801)];
    const west = [at('w1', 35.0, 135.70), at('w2', 35.0, 135.701)];
    const plan = planDistribution([east[0]!, west[0]!, east[1]!, west[1]!], 2, { lat: 35.0, lng: 135.69 });
    expect(plan.map((d) => [...d].sort())).toEqual([['w1', 'w2'], ['e1', 'e2']]);
  });

  it('the Kyoto task: 15 ideas over 5 days, 3 a day, every idea once', () => {
    const ideas = Array.from({ length: 15 }, (_, i) => at(`i${i}`, 35 + i / 100, 135.7 + (i % 4) / 100));
    const plan = planDistribution(ideas, 5);
    expect(plan.map((d) => d.length)).toEqual([3, 3, 3, 3, 3]);
    expect(plan.flat().sort()).toEqual(ideas.map((i) => i.key).sort());
  });
});

describe('the build switch VITE_FEATURE_PLACE_BANK', () => {
  it('is off unless set to a yes', () => {
    expect(isPlaceBankEnabled(undefined)).toBe(false);
    expect(isPlaceBankEnabled('')).toBe(false);
    expect(isPlaceBankEnabled('false')).toBe(false);
    for (const yes of ['true', '1', 'on', 'yes', ' TRUE ']) expect(isPlaceBankEnabled(yes)).toBe(true);
  });
});

describe('a full bank (422 trip_quota_exceeded, resource bank_places)', () => {
  it('says it in its own sentence, with the maximum', () => {
    expect(quotaText({ status: 422, code: 'trip_quota_exceeded', quota: { resource: 'bank_places', maximum: 200 } }))
      .toBe('This trip already has the most ideas it can hold (200). Move one to a day or remove it to add another.');
  });
});
