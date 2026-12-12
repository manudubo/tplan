// @vitest-environment node
// FP-03 (audit 2026-12-12): a create the editor retries after a lost answer (timeout, 502 after the commit) carries the
// Idempotency-Key it made when the change was queued, and the same body, so the server creates the row once.
import { describe, it, expect, vi } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue, classifyError } from '@/pages/trip-edit/saveQueue';
import type { ApiTrip } from '@/types';

const trip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'T', description: null, start_date: '2026-02-22', end_date: '2026-02-26',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24', lat: 35, lng: 135, zoom_level: 12, order_index: 0,
    days: [{ id: '7', destination_id: '5', date: '2026-02-22', label: null, color_hex: '#ff3b30', order_index: 0, activities: [] }],
  }],
} as unknown as ApiTrip);

const lost = () => Object.assign(new Error('bad gateway'), { status: 502 });

function setup() {
  let n = 100;
  const api = {
    createDestination: vi.fn(async () => ({ id: n++, version: 1 })),
    updateDestination: vi.fn(async () => ({ id: 1, version: 2 })),
    createDay: vi.fn(async () => ({ id: n++, version: 1 })),
    createActivity: vi.fn(async () => ({ id: n++, version: 1 })),
    updateActivity: vi.fn(async () => ({ id: 1, version: 2 })),
    reorderActivities: vi.fn(async () => undefined),
  };
  const queue = new SaveQueue({ retryDelaysMs: [0, 0, 0], isOnline: () => true });
  const store = new EditorStore(trip(), api as unknown as EditorApi, queue, { debounceMs: 5 });
  return { store, queue, api, destKey: store.trip.destinations[0]!._key };
}

const keyOf = (call: unknown[]): string | undefined => (call.at(-1) as { idempotencyKey?: string } | undefined)?.idempotencyKey;

describe('editor creates are sent with an Idempotency-Key (FP-03)', () => {
  it('a place whose answer was lost is retried with the same key and the same body', async () => {
    const { store, queue, api, destKey } = setup();
    api.createActivity.mockRejectedValueOnce(lost());
    store.addActivity(destKey, '2026-02-22', { name: 'Kinkaku-ji' });
    await queue.idle();
    expect(api.createActivity).toHaveBeenCalledTimes(2);
    const [first, second] = api.createActivity.mock.calls as unknown as unknown[][];
    expect(keyOf(first!)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(keyOf(second!)).toBe(keyOf(first!));
    expect(second![3]).toEqual(first![3]);
  });

  it('two places get two different keys', async () => {
    const { store, queue, api, destKey } = setup();
    store.addActivity(destKey, '2026-02-22', { name: 'A' });
    store.addActivity(destKey, '2026-02-22', { name: 'B' });
    await queue.idle();
    const [a, b] = api.createActivity.mock.calls as unknown as unknown[][];
    expect(keyOf(a!)).not.toBe(keyOf(b!));
  });

  it('a rename typed while the create is being retried goes as its own save, not into the retried body', async () => {
    const { store, queue, api, destKey } = setup();
    let release!: () => void;
    api.createActivity.mockImplementationOnce(() => new Promise((_, reject) => { release = () => reject(lost()); }));
    const act = store.addActivity(destKey, '2026-02-22', { name: 'Kinkaku-ji' })!;
    await vi.waitFor(() => expect(api.createActivity).toHaveBeenCalledTimes(1));
    store.patchActivity(act._key, { name: 'Golden Pavilion' }, true);
    release();
    await queue.idle();
    const calls = api.createActivity.mock.calls as unknown as unknown[][];
    expect((calls[1]![3] as { name: string }).name).toBe('Kinkaku-ji');
    expect(keyOf(calls[1]!)).toBe(keyOf(calls[0]!));
    expect(api.updateActivity).toHaveBeenCalled();
  });

  it('a city and a day carry a key too, kept across a retry', async () => {
    const { store, queue, api, destKey } = setup();
    api.createDestination.mockRejectedValueOnce(lost());
    api.createDay.mockRejectedValueOnce(lost());
    store.addDestination({ name: 'Nara', country: 'Japan', lat: 34.68, lng: 135.8 }, { start_date: '2026-02-25', end_date: '2026-02-26' });
    store.ensureDay(destKey, '2026-02-23');
    await queue.idle();
    const dests = api.createDestination.mock.calls as unknown as unknown[][];
    const days = api.createDay.mock.calls as unknown as unknown[][];
    expect(dests).toHaveLength(2);
    expect(keyOf(dests[1]!)).toBe(keyOf(dests[0]!));
    expect(keyOf(dests[0]!)).toBeTruthy();
    expect(days).toHaveLength(2);
    expect(keyOf(days[1]!)).toBe(keyOf(days[0]!));
    expect(keyOf(days[0]!)).toBeTruthy();
  });

  it('"the first send is still running" is a wait and retry, not a refusal that drops the change', () => {
    expect(classifyError(Object.assign(new Error('x'), { status: 409, code: 'idempotency_in_progress' })).kind).toBe('transient');
    expect(classifyError(Object.assign(new Error('x'), { status: 409, code: 'stale_trip' })).kind).toBe('permanent');
  });
});
