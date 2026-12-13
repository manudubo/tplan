// @vitest-environment node
// FP-01 / UX-12 (audit 2026-12-12): the editor's changes are kept on this device as data (pages/trip-edit/outbox.ts) and
// sent again after a reload, with the Idempotency-Key and the If-Match they were made with. A save of somebody else in
// between is a visible conflict, never written over; the device's own consecutive saves never conflict.
import { describe, it, expect, vi } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { createMemoryOutboxPort, createOutbox, outboxScope, type OutboxEntry } from '@/pages/trip-edit/outbox';
import type { ApiTrip } from '@/types';

const SCOPE = outboxScope('sub-1', '1');

/** The server's copy: one city (5) with one day (7) holding one place (9), everything at version 3. */
const serverTrip = (over: { actVersion?: number; actName?: string } = {}): ApiTrip => ({
  id: '1', user_id: '1', name: 'T', description: null, start_date: '2026-02-22', end_date: '2026-02-26',
  cover_image_url: null, is_public: false, public_slug: null, version: 3,
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24', lat: 35, lng: 135,
    zoom_level: 12, order_index: 0, version: 3,
    days: [{
      id: '7', destination_id: '5', date: '2026-02-22', label: null, color_hex: '#ff3b30', order_index: 0, version: 3, order_version: 3,
      activities: [{ id: '9', name: over.actName ?? 'Kinkaku-ji', lat: null, lng: null, notes: null, time: null, maps_url: null, is_optional: false, is_generic: false, order_index: 0, version: over.actVersion ?? 3 }],
    }],
  }],
} as unknown as ApiTrip);

function fakeApi() {
  let n = 100;
  return {
    updateTrip: vi.fn(async () => ({ version: 4 })),
    createDestination: vi.fn(async () => ({ id: n++, version: 1 })),
    updateDestination: vi.fn(async () => ({ version: 4 })),
    createDay: vi.fn(async () => ({ id: n++, version: 1, order_version: 1 })),
    updateDay: vi.fn(async () => ({ version: 4 })),
    createActivity: vi.fn(async () => ({ id: n++, version: 1 })),
    updateActivity: vi.fn(async (..._a: unknown[]) => ({ version: 4 })),
    deleteActivity: vi.fn(async () => undefined),
    reorderActivities: vi.fn(async () => undefined),
    moveActivityToDay: vi.fn(async () => undefined),
    upsertHotel: vi.fn(async () => ({ id: 50, version: 1 })),
  };
}
type Api = ReturnType<typeof fakeApi>;

/** One page load: a store on the server's trip, its outbox attached. `online` false: nothing leaves. */
function open(port: ReturnType<typeof createMemoryOutboxPort>, trip: ApiTrip, online: boolean, api: Api = fakeApi()) {
  const queue = new SaveQueue({ retryDelaysMs: [0], isOnline: () => online });
  const store = new EditorStore(trip, api as unknown as EditorApi, queue, { debounceMs: 1, undoMs: 1 });
  const outbox = createOutbox(port, SCOPE);
  store.attachOutbox(outbox);
  return { store, queue, api, outbox };
}

/** Let the outbox's chained writes land. */
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 5)); };

const entries = (port: ReturnType<typeof createMemoryOutboxPort>): OutboxEntry[] => [...port.rows.values()].sort((a, b) => a.seq - b.seq);

/** Reload: a new page reads the server's trip and the entries left on this device, and sends them. */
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

describe('the outbox port and its storage failures', () => {
  it('keeps entries per account and trip; another scope reads none', async () => {
    const port = createMemoryOutboxPort();
    const mine = createOutbox(port, SCOPE);
    const other = createOutbox(port, outboxScope('sub-2', '1'));
    expect(await mine.add('e1', 'Add X', { kind: 'act.delete', ref: 'a#9', version: 3 })).toBe(true);
    expect(await mine.load()).toHaveLength(1);
    expect(await other.load()).toHaveLength(0);
    await mine.remove('e1');
    expect(await mine.load()).toHaveLength(0);
  });

  it('a full or missing storage resolves (never throws) and says why, once', async () => {
    const port = createMemoryOutboxPort();
    const seen: string[] = [];
    const box = createOutbox(port, SCOPE, { onStorage: (s) => seen.push(s) });
    port.failWith = Object.assign(new Error('full'), { name: 'QuotaExceededError' });
    expect(await box.add('e1', 'x', { kind: 'trip.patch', fields: { name: 'N' } })).toBe(false);
    expect(await box.add('e2', 'x', { kind: 'trip.patch', fields: { name: 'N' } })).toBe(false);
    expect(box.storage).toBe('full');
    port.failWith = Object.assign(new Error('denied'), { name: 'SecurityError' });
    expect(await box.load()).toEqual([]);
    expect(box.storage).toBe('unavailable');
    port.failWith = null;
    expect(await box.add('e3', 'x', { kind: 'trip.patch', fields: { name: 'N' } })).toBe(true);
    expect(seen).toEqual(['full', 'unavailable', 'ok']);
  });

  it('a record of another shape is skipped, not a crash', async () => {
    const port = createMemoryOutboxPort();
    port.rows.set('bad', { id: 'bad', scope: SCOPE } as unknown as OutboxEntry);
    expect(await createOutbox(port, SCOPE).load()).toEqual([]);
  });
});

describe('offline edits survive a reload (FP-01)', () => {
  it('a rename made offline is stored, shown again after the reload and sent with the If-Match it was made on', async () => {
    const port = createMemoryOutboxPort();
    const tab = open(port, serverTrip(), false);
    const act = tab.store.trip.destinations[0]!.days[0]!.activities[0]!;
    tab.store.patchActivity(act._key, { name: 'Golden Pavilion' }, true);
    await settle();
    expect(tab.queue.snapshot()).toMatchObject({ status: 'offline', pending: 1, stored: 1 });
    expect(tab.api.updateActivity).not.toHaveBeenCalled();
    expect(entries(port)).toHaveLength(1);

    // The tab is discarded. A new page reads the server (still the old name) and the device's entries.
    const next = await reload(port, serverTrip());
    expect(next.store.trip.destinations[0]!.days[0]!.activities[0]!.name).toBe('Golden Pavilion');
    expect(next.api.updateActivity).toHaveBeenCalledTimes(1);
    const call = next.api.updateActivity.mock.calls[0]!;
    expect(call.slice(1, 4)).toEqual(['5', '7', '9']);
    expect(call[4]).toEqual({ name: 'Golden Pavilion' });
    expect(call[5]).toBe(3); // If-Match: the version the person edited
    expect(entries(port)).toHaveLength(0);
  });

  it('a new day and a place in it, made offline, are created in order after the reload with the keys they were made with', async () => {
    const port = createMemoryOutboxPort();
    const tab = open(port, serverTrip(), false);
    const destKey = tab.store.trip.destinations[0]!._key;
    tab.store.addActivity(destKey, '2026-02-23', { name: 'Fushimi Inari' });
    await settle();
    const [dayEntry, actEntry] = entries(port);
    expect(dayEntry!.intent.kind).toBe('day.create');
    expect(actEntry!.intent).toMatchObject({ kind: 'act.create', dayRef: (dayEntry!.intent as { ref: string }).ref });

    const next = await reload(port, serverTrip());
    const days = next.store.trip.destinations[0]!.days;
    expect(days.map((d) => d.date)).toEqual(['2026-02-22', '2026-02-23']);
    expect(days[1]!.activities.map((a) => a.name)).toEqual(['Fushimi Inari']);
    expect(next.api.createDay).toHaveBeenCalledTimes(1);
    expect((next.api.createDay.mock.calls[0] as unknown[])[3]).toEqual({ idempotencyKey: (dayEntry!.intent as { idem: string }).idem });
    const actCall = next.api.createActivity.mock.calls[0] as unknown[];
    expect(actCall[2]).toBe(String(days[1]!.id)); // the day the server just created
    expect(actCall[4]).toEqual({ idempotencyKey: (actEntry!.intent as { idem: string }).idem });
    expect(entries(port)).toHaveLength(0);
  });

  it('somebody else saved the place in between: the replayed save is a visible conflict, not an overwrite', async () => {
    const port = createMemoryOutboxPort();
    const tab = open(port, serverTrip(), false);
    const act = tab.store.trip.destinations[0]!.days[0]!.activities[0]!;
    tab.store.patchActivity(act._key, { name: 'Mine' }, true);
    await settle();

    const api = fakeApi();
    api.updateActivity.mockImplementation(async (...args: unknown[]) => {
      if (args[5] !== 4) throw Object.assign(new Error('stale'), { status: 409, code: 'stale_trip' });
      return { version: 5 };
    });
    const next = await reload(port, serverTrip({ actVersion: 4, actName: 'Theirs' }), api);
    expect(api.updateActivity).toHaveBeenCalledTimes(1);
    expect(api.updateActivity.mock.calls[0]![5]).toBe(3); // never the version just read (4): that would write over theirs
    const snap = next.queue.snapshot();
    expect(snap.issues).toEqual([expect.objectContaining({ conflict: true })]);
    expect(entries(port)).toHaveLength(0);
  });

  it('the device\'s own consecutive saves never conflict: a save that landed moves the next stored one to the new version', async () => {
    const port = createMemoryOutboxPort();
    let release!: () => void;
    const api = fakeApi();
    api.updateActivity.mockImplementationOnce(async () => ({ version: 4 }));
    api.updateActivity.mockImplementationOnce(() => new Promise(() => { release = () => undefined; })); // the tab dies mid-send
    const tab = open(port, serverTrip(), true, api);
    const act = tab.store.trip.destinations[0]!.days[0]!.activities[0]!;
    tab.store.patchActivity(act._key, { name: 'One' }, true);
    tab.store.patchActivity(act._key, { notes: 'Two' }, true);
    await vi.waitFor(() => expect(api.updateActivity).toHaveBeenCalledTimes(2));
    await settle();
    void release;
    const left = entries(port);
    expect(left).toHaveLength(1);
    expect(left[0]!.intent).toMatchObject({ kind: 'act.patch', ref: 'a#9', version: 4 });

    const next = await reload(port, serverTrip({ actVersion: 4, actName: 'One' }));
    expect(next.api.updateActivity.mock.calls[0]![5]).toBe(4);
    expect(next.queue.snapshot().issues).toEqual([]);
  });

  it('a place added online and edited offline: the stored edit names the place by its server id', async () => {
    const port = createMemoryOutboxPort();
    let online = true;
    const queue = new SaveQueue({ retryDelaysMs: [0], isOnline: () => online });
    const api = fakeApi();
    const store = new EditorStore(serverTrip(), api as unknown as EditorApi, queue, { debounceMs: 1 });
    store.attachOutbox(createOutbox(port, SCOPE));
    const act = store.addActivity(store.trip.destinations[0]!._key, '2026-02-22', { name: 'New' })!;
    await queue.idle();
    online = false;
    queue.setOnline(false);
    store.patchActivity(act._key, { notes: 'later' }, true);
    await settle();
    expect(entries(port).map((e) => e.intent)).toEqual([expect.objectContaining({ kind: 'act.patch', ref: `a#${act.id}`, version: 1 })]);
  });

  it('a change whose row is gone on the server is not sent, and is listed', async () => {
    const port = createMemoryOutboxPort();
    await createOutbox(port, SCOPE).add('e1', 'Save Gone', { kind: 'act.patch', ref: 'a#404', fields: { name: 'x' }, version: 1 });
    const next = await reload(port, serverTrip());
    expect(next.res.gone).toEqual(['Save Gone']);
    expect(next.api.updateActivity).not.toHaveBeenCalled();
    expect(entries(port)).toHaveLength(0);
  });

  it('an addition that had reached the server before the tab went away is not shown twice', async () => {
    const port = createMemoryOutboxPort();
    await createOutbox(port, SCOPE).add('e1', 'Add Kinkaku-ji', { kind: 'act.create', ref: 'n:k1', dayRef: 'd#7', idem: 'k1', body: { name: 'Kinkaku-ji', order_index: 1 } });
    const api = fakeApi();
    api.createActivity.mockResolvedValueOnce({ id: 9, version: 3 }); // the key's first answer: the place that already exists
    const next = await reload(port, serverTrip(), api);
    expect(next.store.trip.destinations[0]!.days[0]!.activities.map((a) => a.id)).toEqual(['9']);
  });

  // Review round 3, item 3: the server requires If-Match on a delete from an editor. A place added and removed while
  // offline is stored with no version (it had none yet); after the reload the delete runs behind the replayed create and
  // says the version that create answered.
  it('a place added and removed offline is created and then deleted with the version the create answered', async () => {
    const port = createMemoryOutboxPort();
    const tab = open(port, serverTrip(), false);
    const kyoto = tab.store.trip.destinations[0]!;
    const added = tab.store.addActivity(kyoto._key, kyoto.days[0]!.date, { name: 'Market' })!;
    tab.store.removeActivity(added._key);
    await new Promise((r) => setTimeout(r, 20)); // the undo window (1 ms here) closes
    await settle();
    expect(entries(port).map((e) => e.intent.kind)).toEqual(['act.create', 'act.delete']);
    expect((entries(port)[1]!.intent as { version?: number }).version).toBeUndefined();

    const next = await reload(port, serverTrip());
    expect(next.api.createActivity).toHaveBeenCalledTimes(1);
    expect(next.api.deleteActivity).toHaveBeenCalledTimes(1);
    const del = next.api.deleteActivity.mock.calls[0] as unknown[];
    expect(del[3]).toBe('100');
    expect(del[4]).toBe(1);
    expect(entries(port)).toHaveLength(0);
  });

  it('a stored delete of a place whose create had reached the server says the version the create\'s key answers', async () => {
    const port = createMemoryOutboxPort();
    const box = createOutbox(port, SCOPE);
    await box.add('e1', 'Add Kinkaku-ji', { kind: 'act.create', ref: 'n:k1', dayRef: 'd#7', idem: 'k1', body: { name: 'Kinkaku-ji', order_index: 1 } });
    await box.add('e2', 'Remove Kinkaku-ji', { kind: 'act.delete', ref: 'n:k1' });
    const api = fakeApi();
    api.createActivity.mockResolvedValueOnce({ id: 9, version: 3 }); // the key's first answer: the place already exists
    await reload(port, serverTrip(), api);
    const del = api.deleteActivity.mock.calls[0] as unknown[];
    expect(del[3]).toBe('9');
    expect(del[4]).toBe(3);
  });

  it('a move and a reorder made offline are sent again with the order version they were made on', async () => {
    const port = createMemoryOutboxPort();
    const tab = open(port, serverTrip(), false);
    const dest = tab.store.trip.destinations[0]!;
    tab.store.addActivity(dest._key, '2026-02-22', { name: 'Second' });
    const second = dest.days[0]!.activities[1]!;
    tab.store.moveActivity(second._key, 0);
    await settle();
    const reorder = entries(port).find((e) => e.intent.kind === 'day.reorder')!;
    expect(reorder.intent).toMatchObject({ dayRef: 'd#7', version: 3 });

    const next = await reload(port, serverTrip());
    expect(next.store.trip.destinations[0]!.days[0]!.activities.map((a) => a.name)).toEqual(['Second', 'Kinkaku-ji']);
    const call = next.api.reorderActivities.mock.calls[0] as unknown[];
    expect(call[4]).toBe(3);
    expect(entries(port)).toHaveLength(0);
  });

  it('a held queue sends nothing until the stored changes are back, and they go first', async () => {
    const port = createMemoryOutboxPort();
    const tab = open(port, serverTrip(), false);
    tab.store.patchTrip({ name: 'Stored' }, true);
    await settle();
    const page = open(port, serverTrip(), true);
    page.queue.hold();
    page.store.patchTrip({ description: 'typed after the reload' }, true);
    await settle();
    expect(page.api.updateTrip).not.toHaveBeenCalled();
    page.store.replayOutbox(await page.outbox.load());
    page.queue.release();
    await page.queue.idle();
    expect(page.api.updateTrip.mock.calls.map((c) => (c as unknown[])[1])).toEqual([{ name: 'Stored' }, { description: 'typed after the reload' }]);
  });

  it('publishing is never stored: it stays in the tab and the status says so', async () => {
    const port = createMemoryOutboxPort();
    const tab = open(port, serverTrip(), false);
    tab.store.patchTrip({ is_public: true }, true);
    await settle();
    expect(entries(port)).toHaveLength(0);
    expect(tab.queue.snapshot()).toMatchObject({ pending: 1, stored: 0 });
  });
});
