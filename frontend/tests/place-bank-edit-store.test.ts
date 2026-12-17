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
