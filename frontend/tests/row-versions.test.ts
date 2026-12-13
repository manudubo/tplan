// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue, classifyError } from '@/pages/trip-edit/saveQueue';
import { describeBanner } from '@/pages/trip-edit/status';
import { keepVersion, versionArg } from '@/pages/trip-edit/model';
import type { ApiTrip } from '@/types';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('mock-token'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  login: vi.fn().mockResolvedValue(undefined),
  revalidateSession: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));

// COLLAB-02 slice 4: every save says which version of the row it saw (If-Match); the answer carries the next one; a stale
// save is refused by the server (409 stale_trip) and the editor says so in words and offers Reload.

const row = (over: object = {}) => ({ version: 1, ...over });
const tripWithVersions = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'Japan', description: null, start_date: '2026-02-22', end_date: '2026-03-24',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [{
    id: '10', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24',
    lat: '35.01', lng: '135.76', zoom_level: 12, order_index: 0, ...row({ version: 4 }),
    hotel: { id: '50', name: 'Inn', lat: null, lng: null, check_in_date: null, check_out_date: null, url: null, ...row({ version: 6 }) },
    days: [{
      id: '20', date: '2026-02-22', label: null, color_hex: null, order_index: 0, ...row({ version: 2 }),
      activities: [{ id: '30', name: 'Temple', lat: null, lng: null, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null, ...row({ version: 3 }) }],
    }],
  }],
} as unknown as ApiTrip);

function makeApi() {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const versions = new Map<string, number>();
  const bump = (key: string, args: unknown[], at: number) => {
    const sent = args[at] as number | undefined;
    const next = (sent ?? versions.get(key) ?? 1) + 1;
    versions.set(key, next);
    return { id: 1, version: next };
  };
  const rec = (fn: string, result: (args: unknown[]) => unknown) => vi.fn(async (...args: unknown[]) => { calls.push({ fn, args }); return result(args); });
  const api = {
    updateTrip: rec('updateTrip', () => ({})),
    createDestination: rec('createDestination', () => ({ id: 100, version: 1, days: [] })),
    updateDestination: rec('updateDestination', (a) => bump('dest', a, 3)),
    deleteDestination: rec('deleteDestination', () => undefined),
    createDay: rec('createDay', () => ({ id: 101, version: 1, activities: [] })),
    updateDay: rec('updateDay', (a) => bump('day', a, 4)),
    deleteDay: rec('deleteDay', () => undefined),
    upsertHotel: rec('upsertHotel', (a) => bump('hotel', a, 3)),
    deleteHotel: rec('deleteHotel', () => undefined),
    createActivity: rec('createActivity', () => ({ id: 102, version: 1 })),
    updateActivity: rec('updateActivity', (a) => bump('act', a, 5)),
    deleteActivity: rec('deleteActivity', () => undefined),
    reorderActivities: rec('reorderActivities', () => []),
    moveActivityToDay: rec('moveActivityToDay', () => ({ activity: {}, target: [], source: [] })),
    createTransit: rec('createTransit', () => ({ id: 7, version: 1 })),
    updateTransit: rec('updateTransit', (a) => bump('leg', a, 3)),
    deleteTransit: rec('deleteTransit', () => undefined),
  };
  return { api: api as unknown as EditorApi & typeof api, calls };
}

function setup() {
  const { api, calls } = makeApi();
  const queue = new SaveQueue({ retryDelaysMs: [] });
  const store = new EditorStore(tripWithVersions(), api, queue, { debounceMs: 100, undoMs: 1000 });
  return { store, api, calls, queue };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('the editor sends the version it holds', () => {
  it('a destination, day, place and hotel save carry their own version as the last argument', async () => {
    const { store, calls, queue } = setup();
    const dest = store.trip.destinations[0]!;
    const day = dest.days[0]!;
    const act = day.activities[0]!;
    store.patchDestination(dest._key, { city_name: 'Kyoto City' }, true);
    store.patchDay(day._key, { label: 'Day 1' });
    store.patchActivity(act._key, { name: 'Golden Temple' }, true);
    store.setHotel(dest._key, { name: 'Ryokan', lat: null, lng: null, url: null, check_in_date: null, check_out_date: null } as never);
    await vi.advanceTimersByTimeAsync(200);
    await queue.idle();
    const sent = (fn: string) => calls.find((c) => c.fn === fn)!.args;
    expect(sent('updateDestination')[3]).toBe(4);
    expect(sent('updateDay')[4]).toBe(2);
    expect(sent('updateActivity')[5]).toBe(3);
    expect(sent('upsertHotel')[3]).toBe(6);
  });

  it('keeps the version the answer carried, so consecutive saves of one row never conflict with themselves', async () => {
    const { store, calls, queue } = setup();
    const act = store.trip.destinations[0]!.days[0]!.activities[0]!;
    store.patchActivity(act._key, { name: 'One' }, true);
    await queue.idle();
    store.patchActivity(act._key, { name: 'Two' }, true);
    await queue.idle();
    store.patchActivity(act._key, { name: 'Three' }, true);
    await queue.idle();
    const versions = calls.filter((c) => c.fn === 'updateActivity').map((c) => c.args[5]);
    expect(versions).toEqual([3, 4, 5]);
    expect(act.version).toBe(6);
  });

  it('a row just created has the version 1 the server answered, and its next save says so', async () => {
    const { store, calls, queue } = setup();
    const dest = store.trip.destinations[0]!;
    const day = dest.days[0]!;
    const added = store.addActivity(dest._key, day.date, { name: 'Market' })!;
    await queue.idle();
    expect(added.version).toBe(1);
    store.patchActivity(added._key, { name: 'Fish market' }, true);
    await queue.idle();
    expect(calls.filter((c) => c.fn === 'updateActivity').at(-1)!.args[5]).toBe(1);
  });

  it('a delete of a place, a hotel or a destination carries the version it saw too (audit SV-02)', async () => {
    const { store, calls, queue } = setup();
    const dest = store.trip.destinations[0]!;
    const act = dest.days[0]!.activities[0]!;
    store.removeActivity(act._key);
    store.removeHotel(dest._key);
    await vi.advanceTimersByTimeAsync(5_000);
    await queue.idle();
    store.removeDestination(dest._key);
    await vi.advanceTimersByTimeAsync(60_000);
    await queue.idle();
    const sent = (fn: string) => calls.find((c) => c.fn === fn)!.args;
    expect(sent('deleteActivity')[4]).toBe(3);
    expect(sent('deleteHotel')[2]).toBe(6);
    expect(sent('deleteDestination')[2]).toBe(4);
  });

  // Review round 3, item 3: the server requires If-Match on these deletes for an editor (428 without it). A row added on
  // this page has no version until its create answers; the delete waits behind the create in the queue and reads the
  // version when it runs, so it always says the version the create answered, even when it was asked for while the create
  // was still in flight.
  it('a row added on this page and deleted while its create is in flight sends the version the create answered', async () => {
    const { store, api, calls, queue } = setup();
    const gate: Array<() => void> = [];
    const held = <T,>(value: T) => () => new Promise<T>((resolve) => { gate.push(() => resolve(value)); });
    api.createDestination.mockImplementationOnce(held({ id: 200, version: 1, days: [] }) as never);
    api.createActivity.mockImplementationOnce(held({ id: 300, version: 1 }) as never);
    const kyoto = store.trip.destinations[0]!;
    const added = store.addActivity(kyoto._key, kyoto.days[0]!.date, { name: 'Market' })!;
    const osaka = store.addDestination({ name: 'Osaka', country: 'Japan', lat: 34.69, lng: 135.5 });
    expect(added.version).toBeUndefined();
    expect(osaka.version).toBeUndefined();
    store.removeActivity(added._key);
    store.removeDestination(osaka._key);
    await vi.advanceTimersByTimeAsync(60_000); // both undo windows close while the creates are still unanswered
    while (gate.length > 0) { gate.shift()!(); await vi.advanceTimersByTimeAsync(0); }
    await queue.idle();
    const sent = (fn: string) => calls.find((c) => c.fn === fn)!.args;
    expect(sent('deleteActivity')[3]).toBe('300');
    expect(sent('deleteActivity')[4]).toBe(1);
    expect(sent('deleteDestination')[1]).toBe('200');
    expect(sent('deleteDestination')[2]).toBe(1);
  });

  it('a leg added on this page and deleted later sends the version its create answered', async () => {
    const { store, calls, queue } = setup();
    const osaka = store.addDestination({ name: 'Osaka', country: 'Japan', lat: 34.69, lng: 135.5 });
    await queue.idle();
    const editor = store.transitEditor;
    const leg = editor.add(store.trip.destinations[0]!._key, osaka._key)!;
    editor.patch(leg._key, { carrier: 'JR' });
    expect(editor.finish(leg._key)).toBe('saved');
    editor.remove(leg._key);
    await vi.advanceTimersByTimeAsync(60_000);
    await queue.idle();
    const del = calls.find((c) => c.fn === 'deleteTransit')!.args;
    expect(del[1]).toBe('7');
    expect(del[2]).toBe(1);
  });

  it('sends no version for a row that has none (an older backend, a fake): the argument is absent, not undefined', async () => {
    const { api, calls } = makeApi();
    const plain = tripWithVersions();
    for (const d of plain.destinations) { delete (d as { version?: number }).version; }
    const queue = new SaveQueue({ retryDelaysMs: [] });
    const store = new EditorStore(plain, api, queue, { debounceMs: 100, undoMs: 1000 });
    store.patchDestination(store.trip.destinations[0]!._key, { city_name: 'Kyoto City' }, true);
    await queue.idle();
    expect(calls.find((c) => c.fn === 'updateDestination')!.args).toHaveLength(3);
  });

  it('versionArg and keepVersion are the whole mechanism', () => {
    expect(versionArg({})).toEqual([]);
    expect(versionArg({ version: 9 })).toEqual([9]);
    const r: { version?: number } = {};
    keepVersion(r, undefined);
    keepVersion(r, {});
    expect(r.version).toBeUndefined();
    keepVersion(r, { version: 2 });
    expect(r.version).toBe(2);
  });
});

describe('a stale save is said in words, with Reload', () => {
  const stale = Object.assign(new Error('x'), { status: 409, code: 'stale_trip' });

  it('409 stale_trip and 428 read "Someone else changed this trip. Reload to see their changes."; another 409 keeps its older text', () => {
    expect(classifyError(stale)).toEqual({ kind: 'permanent', message: 'Someone else changed this trip. Reload to see their changes.' });
    expect(classifyError(Object.assign(new Error('x'), { status: 428, code: 'precondition_required' })).message).toBe('Someone else changed this trip. Reload to see their changes.');
    expect(classifyError(Object.assign(new Error('x'), { status: 409, code: 'other' })).message).toBe('This trip changed elsewhere. Reload to see the latest.');
  });

  it('the refused save is dropped (retrying cannot help), listed with its label, and the banner offers Reload', async () => {
    const { store, api, queue } = setup();
    api.updateActivity.mockRejectedValueOnce(stale);
    const act = store.trip.destinations[0]!.days[0]!.activities[0]!;
    store.patchActivity(act._key, { name: 'Mine' }, true);
    await queue.idle();
    const snap = queue.snapshot();
    expect(snap.status).toBe('idle');
    expect(snap.issues).toHaveLength(1);
    expect(snap.issues[0]!.message).toBe('Someone else changed this trip. Reload to see their changes.');
    const banner = describeBanner(snap)!;
    expect(banner).toMatchObject({ kind: 'issues', reload: true, retry: false });
    expect(banner.detail).toContain('Someone else changed this trip');
  });
});
