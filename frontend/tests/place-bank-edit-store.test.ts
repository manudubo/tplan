// @vitest-environment node
// Round 5 of the place bank (docs/design/PLACE-BANK.md) in the editor's store: what was "No hecho" in round 4. Each change is
// optimistic, goes through the save queue and the outbox on this device (If-Match with the version it was made on,
// Idempotency-Key for what creates a row) and is sent again after a reload.
import { describe, it, expect, vi } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { createMemoryOutboxPort, createOutbox, outboxScope, versionRow, type OutboxEntry } from '@/pages/trip-edit/outbox';
import type { ApiTrip } from '@/types';

const SCOPE = outboxScope('sub-1', '1');

/** Two cities: Kyoto (5) with the day 7 holding the place 9, and Osaka (6) without days. The bank holds the idea 30 at version 2. */
const serverTrip = (over: { bank?: unknown[] } = {}): ApiTrip => ({
  id: '1', user_id: '1', name: 'Kansai', description: null, start_date: '2026-03-01', end_date: '2026-03-07',
  cover_image_url: null, is_public: false, public_slug: null, version: 3,
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-03-01', end_date: '2026-03-04', lat: 35.01, lng: 135.77,
    zoom_level: 12, order_index: 0, version: 3,
    days: [{
      id: '7', destination_id: '5', date: '2026-03-01', label: null, color_hex: '#ff3b30', order_index: 0, version: 3, order_version: 3,
      activities: [{ id: '9', name: 'Kinkaku-ji', lat: '35.0394', lng: '135.7292', notes: 'Early', time: '09:00', maps_url: null, is_optional: false, is_generic: false, order_index: 0, version: 4 }],
    }],
  }, {
    id: '6', trip_id: '1', city_name: 'Osaka', country: 'Japan', start_date: '2026-03-05', end_date: '2026-03-07', lat: 34.69, lng: 135.5,
    zoom_level: 12, order_index: 1, version: 3, days: [],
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
    updateBankPlace: vi.fn(async (_t: unknown, _b: unknown, _d: unknown, v?: number) => ({ id: 30, version: (v ?? 1) + 1 })),
    unscheduleActivity: vi.fn(async (..._a: unknown[]) => ({ id: n++, version: 1 })),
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

describe('editing an idea (name, notes)', () => {
  it('shows at once and sends one PATCH with the idea version as If-Match; the answered version is kept for what follows', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), serverTrip(), true);
    const key = store.trip.bank[0]!._key;
    expect(store.patchBankPlace(key, { name: 'Nanzen-ji temple', notes: 'Aqueduct' })).toBe(true);
    expect(store.idea(key)).toMatchObject({ name: 'Nanzen-ji temple', notes: 'Aqueduct' });
    await queue.idle();
    expect(api.updateBankPlace).toHaveBeenCalledWith('1', '30', { name: 'Nanzen-ji temple', notes: 'Aqueduct' }, 2);
    expect(store.idea(key)!.version).toBe(3);
    store.removeBankPlace(key);
    store.commitDelete();
    await queue.idle();
    expect(api.deleteBankPlace).toHaveBeenCalledWith('1', '30', 3);
  });

  it('nothing changed, or an unknown idea: no call', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), serverTrip(), true);
    expect(store.patchBankPlace(store.trip.bank[0]!._key, { name: 'Nanzen-ji' })).toBe(false);
    expect(store.patchBankPlace('nope', { name: 'x' })).toBe(false);
    await queue.idle();
    expect(api.updateBankPlace).not.toHaveBeenCalled();
  });

  it('offline: the edit waits on the device (bank.patch, the version it was made on) and goes again after a reload', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, serverTrip(), false);
    first.store.patchBankPlace(first.store.trip.bank[0]!._key, { notes: 'Aqueduct' });
    await settle();
    const [kept] = entries(port);
    expect(kept!.intent).toEqual({ kind: 'bank.patch', ref: 'b#30', fields: { notes: 'Aqueduct' }, version: 2 });
    expect(versionRow(kept!.intent)).toBe('b#30');

    const page = await reload(port, serverTrip());
    expect(page.store.trip.bank[0]).toMatchObject({ name: 'Nanzen-ji', notes: 'Aqueduct' });
    expect(page.api.updateBankPlace).toHaveBeenCalledWith('1', '30', { notes: 'Aqueduct' }, 2);
    expect(entries(port)).toEqual([]);
  });

  it('an edit of an idea added on this device before its create was confirmed waits behind the create and names the new id', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), serverTrip({ bank: [] }), true);
    const idea = store.addBankPlace({ name: 'Gion' });
    store.patchBankPlace(idea._key, { name: 'Gion at night' });
    await queue.idle();
    expect(api.createBankPlace).toHaveBeenCalledTimes(1);
    expect(api.updateBankPlace).toHaveBeenCalledWith('1', '100', { name: 'Gion at night' }, 1);
  });

  it('the edit of an idea that is gone after a reload is listed as lost, not sent', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, serverTrip(), false);
    first.store.patchBankPlace(first.store.trip.bank[0]!._key, { notes: 'x' });
    await settle();
    const page = await reload(port, serverTrip({ bank: [] }));
    expect(page.res.gone).toHaveLength(1);
    expect(page.api.updateBankPlace).not.toHaveBeenCalled();
  });
});

describe('the city of an idea (0043)', () => {
  const withCity = (): ApiTrip => serverTrip({ bank: [
    { id: 30, version: 2, name: 'Nanzen-ji', lat: null, lng: null, notes: null, maps_url: null, destination_id: null },
    { id: 31, version: 1, name: 'Fushimi Inari', lat: null, lng: null, notes: null, maps_url: null, destination_id: 5 },
    { id: 32, version: 1, name: 'Dotonbori', lat: null, lng: null, notes: null, maps_url: null, destination_id: 6 },
  ] });

  it('a city shows its own ideas and those of the whole trip, in the order they were added', () => {
    const { store } = open(createMemoryOutboxPort(), withCity(), true);
    const [kyoto, osaka] = store.trip.destinations;
    expect(store.ideasFor(kyoto!._key).map((i) => i.name)).toEqual(['Nanzen-ji', 'Fushimi Inari']);
    expect(store.ideasFor(osaka!._key).map((i) => i.name)).toEqual(['Nanzen-ji', 'Dotonbori']);
    expect(store.ideasFor('nope').map((i) => i.name)).toEqual(['Nanzen-ji']);
  });

  it('an idea of a city sends its server id; an idea of the whole trip sends the body it always did', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), withCity(), true);
    const osaka = store.trip.destinations[1]!;
    store.addBankPlace({ name: 'Kuromon', destKey: osaka._key });
    store.addBankPlace({ name: 'Anywhere' });
    await queue.idle();
    expect(api.createBankPlace.mock.calls[0]![1]).toEqual({ name: 'Kuromon', lat: null, lng: null, notes: null, maps_url: null, destination_id: 6 });
    expect(api.createBankPlace.mock.calls[1]![1]).toEqual({ name: 'Anywhere', lat: null, lng: null, notes: null, maps_url: null });
    expect(store.ideasFor(store.trip.destinations[0]!._key).map((i) => i.name)).not.toContain('Kuromon');
  });

  it('moving an idea to another city, or back to the whole trip, is one PATCH with If-Match', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), withCity(), true);
    const [kyoto, osaka] = store.trip.destinations;
    const key = store.trip.bank[1]!._key;
    expect(store.patchBankPlace(key, { dest: osaka!._key })).toBe(true);
    expect(store.ideasFor(kyoto!._key).some((i) => i._key === key)).toBe(false);
    await queue.idle();
    expect(api.updateBankPlace).toHaveBeenLastCalledWith('1', '31', { destination_id: 6 }, 1);
    expect(store.patchBankPlace(key, { dest: osaka!._key })).toBe(false);
    expect(store.patchBankPlace(key, { dest: null })).toBe(true);
    await queue.idle();
    expect(api.updateBankPlace).toHaveBeenLastCalledWith('1', '31', { destination_id: null }, 2);
    expect(store.ideasFor(kyoto!._key).some((i) => i._key === key)).toBe(true);
  });

  it('offline: the new city of an idea is kept on this device and sent after a reload, with the city found again', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, withCity(), false);
    const osaka = first.store.trip.destinations[1]!;
    first.store.patchBankPlace(first.store.trip.bank[0]!._key, { dest: osaka._key });
    first.store.addBankPlace({ name: 'Kuromon', destKey: osaka._key });
    await settle();
    expect(entries(port).map((e) => e.intent.kind)).toEqual(['bank.patch', 'bank.create']);
    const api = fakeApi();
    const { store } = await reload(port, withCity(), api);
    expect(api.updateBankPlace).toHaveBeenCalledWith('1', '30', { destination_id: 6 }, 2);
    expect(api.createBankPlace.mock.calls[0]![1]).toMatchObject({ name: 'Kuromon', destination_id: 6 });
    const osakaNow = store.trip.destinations[1]!._key;
    expect(store.ideasFor(osakaNow).map((i) => i.name)).toEqual(['Nanzen-ji', 'Dotonbori', 'Kuromon']);
    expect(store.ideasFor(store.trip.destinations[0]!._key).map((i) => i.name)).toEqual(['Fushimi Inari']);
  });
});

describe('a place of a day back to the ideas', () => {
  it('leaves the day and shows among the ideas at once, of its city; Undo puts it back and sends nothing', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), serverTrip(), true);
    const kyoto = store.trip.destinations[0]!;
    const place = kyoto.days[0]!.activities[0]!;
    const undo: unknown[] = [];
    store.onUndo((u) => undo.push(u));
    const idea = store.moveActivityToBank(place._key)!;
    expect(idea).toMatchObject({ name: 'Kinkaku-ji', notes: 'Early', _dest: kyoto._key });
    expect(kyoto.days[0]!.activities).toEqual([]);
    expect(store.ideasFor(kyoto._key).map((i) => i.name)).toEqual(['Nanzen-ji', 'Kinkaku-ji']);
    expect(undo.at(-1)).toEqual({ label: 'Kinkaku-ji', verb: 'toBank' });
    expect(store.undoDelete()).toBe(true);
    expect(kyoto.days[0]!.activities.map((a) => a.name)).toEqual(['Kinkaku-ji']);
    expect(store.trip.bank.map((i) => i.name)).toEqual(['Nanzen-ji']);
    await queue.idle();
    expect(api.unscheduleActivity).not.toHaveBeenCalled();
  });

  it('once the undo window closes: one atomic call with If-Match (the place version) and an Idempotency-Key; the idea gets its id', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), serverTrip(), true);
    const place = store.trip.destinations[0]!.days[0]!.activities[0]!;
    const idea = store.moveActivityToBank(place._key)!;
    store.commitDelete();
    await queue.idle();
    expect(api.unscheduleActivity).toHaveBeenCalledTimes(1);
    const [trip, dest, day, act, opts] = api.unscheduleActivity.mock.calls[0]! as [string, string, string, string, { version: number; idempotencyKey: string }];
    expect([trip, dest, day, act, opts.version]).toEqual(['1', '5', '7', '9', 4]);
    expect(opts.idempotencyKey).toMatch(/\S{8,}/);
    expect(idea.id).toBe('100');
    expect(store.trip.bank.map((i) => i.name)).toEqual(['Nanzen-ji', 'Kinkaku-ji']);
    store.patchBankPlace(idea._key, { name: 'Kinkaku-ji (Golden)' });
    await queue.idle();
    expect(api.updateBankPlace).toHaveBeenLastCalledWith('1', '100', { name: 'Kinkaku-ji (Golden)' }, 1);
    expect(store.moveActivityToBank('nope')).toBeNull();
  });

  it('offline: kept on this device and sent after a reload with the same key; the place stays off the day and the idea in the bank', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, serverTrip(), false);
    first.store.moveActivityToBank(first.store.trip.destinations[0]!.days[0]!.activities[0]!._key);
    first.store.commitDelete();
    await settle();
    const kept = entries(port);
    expect(kept.map((e) => e.intent)).toEqual([expect.objectContaining({ kind: 'act.toBank', ref: 'a#9', version: 4 })]);
    const api = fakeApi();
    const { store } = await reload(port, serverTrip(), api);
    expect(api.unscheduleActivity).toHaveBeenCalledTimes(1);
    const opts = api.unscheduleActivity.mock.calls[0]![4] as { version: number; idempotencyKey: string };
    expect(opts).toEqual({ version: 4, idempotencyKey: (kept[0]!.intent as { idem: string }).idem });
    expect(store.trip.destinations[0]!.days[0]!.activities).toEqual([]);
    expect(store.trip.bank.map((i) => [i.name, i.id])).toEqual([['Nanzen-ji', '30'], ['Kinkaku-ji', '100']]);
    expect(entries(port)).toEqual([]);
  });

  it('after a reload where the call had already reached the server (the place is gone): nothing is sent again', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, serverTrip(), false);
    first.store.moveActivityToBank(first.store.trip.destinations[0]!.days[0]!.activities[0]!._key);
    first.store.commitDelete();
    await settle();
    const done = serverTrip({ bank: [
      { id: 30, version: 2, name: 'Nanzen-ji', lat: null, lng: null, notes: null, maps_url: null },
      { id: 41, version: 1, name: 'Kinkaku-ji', lat: null, lng: null, notes: 'Early', maps_url: null, destination_id: 5 },
    ] });
    (done.destinations[0]!.days[0]! as { activities: unknown[] }).activities = [];
    const api = fakeApi();
    const { store } = await reload(port, done, api);
    expect(api.unscheduleActivity).not.toHaveBeenCalled();
    expect(store.trip.bank.map((i) => i.name)).toEqual(['Nanzen-ji', 'Kinkaku-ji']);
  });
});

describe('the undo of "Spread over the days"', () => {
  const three = (): ApiTrip => serverTrip({ bank: [
    { id: 30, version: 2, name: 'Nanzen-ji', lat: null, lng: null, notes: null, maps_url: null },
    { id: 31, version: 1, name: 'Fushimi Inari', lat: null, lng: null, notes: null, maps_url: null },
    { id: 32, version: 1, name: 'Ginkaku-ji', lat: null, lng: null, notes: null, maps_url: null },
  ] });

  it('every idea goes to its day at once, with one undo window; Undo puts them back in their order, takes out the new days and sends no move', async () => {
    const { store, api } = open(createMemoryOutboxPort(), three(), false);
    const kyoto = store.trip.destinations[0]!;
    const undo: unknown[] = [];
    store.onUndo((u) => undo.push(u));
    const [a, b, c] = store.trip.bank.map((i) => i._key);
    expect(store.spreadBankPlaces(kyoto._key, [{ key: a!, date: '2026-03-01' }, { key: b!, date: '2026-03-02' }, { key: c!, date: '2026-03-02' }])).toBe(3);
    expect(store.trip.bank).toEqual([]);
    expect(kyoto.days.map((d) => [d.date, d.activities.map((x) => x.name)])).toEqual([
      ['2026-03-01', ['Kinkaku-ji', 'Nanzen-ji']], ['2026-03-02', ['Fushimi Inari', 'Ginkaku-ji']],
    ]);
    expect(undo.at(-1)).toEqual({ label: '3 places', verb: 'spread' });
    expect(store.undoDelete()).toBe(true);
    expect(store.trip.bank.map((i) => i.name)).toEqual(['Nanzen-ji', 'Fushimi Inari', 'Ginkaku-ji']);
    expect(kyoto.days.map((d) => [d.date, d.activities.map((x) => x.name)])).toEqual([['2026-03-01', ['Kinkaku-ji']]]);
    await settle();
    expect(api.scheduleBankPlace).not.toHaveBeenCalled();
    expect(api.createDay).not.toHaveBeenCalled();
  });

  it('when the window closes the moves are sent, each with its own key and If-Match; another change closes the window first', async () => {
    const { store, queue, api } = open(createMemoryOutboxPort(), three(), true);
    const kyoto = store.trip.destinations[0]!;
    const [a, b] = store.trip.bank.map((i) => i._key);
    store.spreadBankPlaces(kyoto._key, [{ key: a!, date: '2026-03-01' }, { key: b!, date: '2026-03-01' }]);
    await queue.idle();
    expect(api.scheduleBankPlace).not.toHaveBeenCalled();
    store.patchBankPlace(store.trip.bank[0]!._key, { notes: 'Moss garden' });
    await queue.idle();
    expect(api.scheduleBankPlace.mock.calls.map((x) => [x[1], x[2], (x[3] as { version: number }).version])).toEqual([['30', 7, 2], ['31', 7, 1]]);
    const keys = api.scheduleBankPlace.mock.calls.map((x) => (x[3] as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    expect(api.updateBankPlace).toHaveBeenCalledWith('1', '32', { notes: 'Moss garden' }, 1);
    expect(store.undoDelete()).toBe(false);
  });

  it('offline: once final, the moves are kept on this device and sent after a reload', async () => {
    const port = createMemoryOutboxPort();
    const first = open(port, three(), false);
    const kyoto = first.store.trip.destinations[0]!;
    first.store.spreadBankPlaces(kyoto._key, first.store.trip.bank.map((i) => ({ key: i._key, date: '2026-03-01' })));
    expect(first.queue.hasPending()).toBe(false); // nothing queued while the window is open
    first.store.commitDelete();
    await settle();
    expect(entries(port).map((e) => e.intent.kind)).toEqual(['bank.schedule', 'bank.schedule', 'bank.schedule']);
    const api = fakeApi();
    const { store } = await reload(port, three(), api);
    expect(api.scheduleBankPlace).toHaveBeenCalledTimes(3);
    expect(store.trip.bank).toEqual([]);
  });
});
