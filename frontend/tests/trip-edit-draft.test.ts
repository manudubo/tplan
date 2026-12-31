import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import {
  saveDraft, loadDraft, clearDraft, planRestore, applyRestore, draftKey, snapshotTrip,
  DRAFT_VERSION, MAX_DRAFT_BYTES, MAX_DRAFT_AGE_MS, type DraftStorage,
} from '@/pages/trip-edit/draft';
import { clearUserStorage, DRAFT_KEY_PREFIX } from '@/auth/clientState';
import type { ApiTrip } from '@/types';

const server = (): ApiTrip => ({
  id: '7', user_id: '99', name: 'Japan', description: null, start_date: '2026-02-22', end_date: '2026-03-24',
  cover_image_url: null, is_public: false, public_slug: null, countries: [],
  destinations: [{
    id: '10', trip_id: '7', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24',
    lat: 35.01, lng: 135.76, zoom_level: 12, order_index: 0,
    days: [{
      id: '20', date: '2026-02-22', label: null, color_hex: null, order_index: 0,
      activities: [{ id: '30', name: 'Fushimi Inari', lat: 34.96, lng: 135.77, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null }],
    }],
  }],
});

function makeStore(t: ApiTrip) {
  const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: 500 })) }) as unknown as EditorApi;
  const queue = new SaveQueue({ retryDelaysMs: [] });
  return new EditorStore(t, api, queue, { debounceMs: 10, undoMs: 100 });
}

function memoryStorage(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('draft storage', () => {
  it('round-trips a snapshot under a per-trip versioned key', () => {
    const st = memoryStorage();
    const store = makeStore(server());
    expect(saveDraft('7', store.trip, 1000, st)).toBe('saved');
    expect([...st.map.keys()]).toEqual([`${DRAFT_KEY_PREFIX}v${DRAFT_VERSION}.7`]);
    expect(draftKey('7')).toBe([...st.map.keys()][0]);
    const d = loadDraft('7', 2000, st);
    expect(d?.tripId).toBe('7');
    expect(d?.trip.destinations[0]?.days[0]?.activities[0]?.name).toBe('Fushimi Inari');
    expect(loadDraft('8', 2000, st)).toBeNull();
  });

  it('keeps no user id, no is_public and no token-like field in the snapshot', () => {
    const store = makeStore({ ...server(), is_public: true, public_slug: 'secret-slug' });
    const text = JSON.stringify(snapshotTrip(store.trip));
    expect(text).not.toContain('user_id');
    expect(text).not.toContain('is_public');
    expect(text).not.toContain('secret-slug');
    expect(text).not.toMatch(/token|bearer/i);
  });

  it('refuses a draft over the size limit and drops the older one', () => {
    const st = memoryStorage();
    const store = makeStore(server());
    expect(saveDraft('7', store.trip, 1, st)).toBe('saved');
    store.trip.description = 'x'.repeat(MAX_DRAFT_BYTES);
    expect(saveDraft('7', store.trip, 2, st)).toBe('too_large');
    expect(st.map.size).toBe(0);
  });

  it('ignores corrupt, foreign-version and expired drafts', () => {
    const st = memoryStorage();
    st.map.set(draftKey('7'), '{not json');
    expect(loadDraft('7', 0, st)).toBeNull();
    st.map.set(draftKey('7'), JSON.stringify({ v: 99, tripId: '7', savedAt: 0, trip: { name: 'a', destinations: [] } }));
    expect(loadDraft('7', 0, st)).toBeNull();
    st.map.set(draftKey('7'), JSON.stringify({ v: DRAFT_VERSION, tripId: '7', savedAt: 0, trip: { name: 'a', destinations: [] } }));
    expect(loadDraft('7', MAX_DRAFT_AGE_MS + 1, st)).toBeNull();
    expect(loadDraft('7', 5, st)?.trip.name).toBe('a');
  });

  it('survives a storage that throws', () => {
    const bad: DraftStorage = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('quota'); }, removeItem: () => { throw new Error('x'); } };
    const store = makeStore(server());
    expect(saveDraft('7', store.trip, 1, bad)).toBe('unavailable');
    expect(loadDraft('7', 1, bad)).toBeNull();
    expect(() => clearDraft('7', bad)).not.toThrow();
    expect(saveDraft('7', store.trip, 1, null)).toBe('unavailable');
  });

  it('is removed at sign-out with the other per-account state, tokens never involved', () => {
    window.sessionStorage.setItem(draftKey('7'), '{}');
    window.sessionStorage.setItem('keep', '1');
    expect(clearUserStorage()).toBeGreaterThanOrEqual(1);
    expect(window.sessionStorage.getItem(draftKey('7'))).toBeNull();
    expect(window.sessionStorage.getItem('keep')).toBe('1');
    window.sessionStorage.clear();
  });
});

describe('planRestore', () => {
  it('has nothing to restore when the server already holds the draft', () => {
    const store = makeStore(server());
    const st = memoryStorage();
    saveDraft('7', store.trip, 1, st);
    expect(planRestore(loadDraft('7', 1, st)!, makeStore(server()))).toEqual([]);
  });

  it('restores typed text, a new place and a new destination after a fresh load', async () => {
    // The person typed in a stale tab: the draft is the local trip with its unsynced edits.
    const typing = makeStore(server());
    typing.patchTrip({ name: 'Japan 2026' });
    typing.patchActivity(typing.trip.destinations[0]!.days[0]!.activities[0]!._key, { notes: 'Go at dawn' });
    typing.addActivity(typing.trip.destinations[0]!._key, '2026-02-22', { name: 'Nishiki Market' });
    typing.addDestination({ name: 'Osaka', country: 'Japan', lat: 34.69, lng: 135.5 }, { start_date: '2026-02-25', end_date: '2026-02-27' });
    const st = memoryStorage();
    saveDraft('7', typing.trip, 1, st);

    const fresh = makeStore(server());
    const steps = planRestore(loadDraft('7', 1, st)!, fresh);
    expect(steps.map((s) => s.label)).toEqual(['Trip details', 'Fushimi Inari', 'Nishiki Market', 'Osaka']);
    applyRestore(steps);
    expect(fresh.trip.name).toBe('Japan 2026');
    expect(fresh.trip.destinations.map((d) => d.city_name)).toEqual(['Kyoto', 'Osaka']);
    expect(fresh.trip.destinations[0]!.days[0]!.activities.map((a) => [a.name, a.notes])).toEqual([['Fushimi Inari', 'Go at dawn'], ['Nishiki Market', null]]);
    expect(fresh.hasUnsynced()).toBe(true); // goes through the normal save queue
  });

  it('restores the address of a place (0044), typed in a stale tab', () => {
    const typing = makeStore(server());
    typing.patchActivity(typing.trip.destinations[0]!.days[0]!.activities[0]!._key, { address: '68 Fukakusa Yabunouchicho' });
    const st = memoryStorage();
    saveDraft('7', typing.trip, 1, st);
    const fresh = makeStore(server());
    const steps = planRestore(loadDraft('7', 1, st)!, fresh);
    expect(steps.map((s) => s.label)).toEqual(['Fushimi Inari']);
    applyRestore(steps);
    expect(fresh.trip.destinations[0]!.days[0]!.activities[0]!.address).toBe('68 Fukakusa Yabunouchicho');
  });

  it('does not duplicate a row the server already created before the page left', () => {
    const typing = makeStore(server());
    typing.addActivity(typing.trip.destinations[0]!._key, '2026-02-22', { name: 'Nishiki Market' });
    const st = memoryStorage();
    saveDraft('7', typing.trip, 1, st);
    const s = server();
    s.destinations[0]!.days[0]!.activities.push({ id: '31', name: 'Nishiki Market', lat: null, lng: null, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 1, time: null });
    expect(planRestore(loadDraft('7', 1, st)!, makeStore(s))).toEqual([]);
  });

  it('never resurrects rows the server no longer has and never restores publishing', () => {
    const typing = makeStore({ ...server(), is_public: true, public_slug: 'abc' });
    typing.patchTrip({ is_public: false });
    const st = memoryStorage();
    saveDraft('7', typing.trip, 1, st);
    const s = server();
    s.destinations = [];
    const fresh = makeStore(s);
    expect(planRestore(loadDraft('7', 1, st)!, fresh)).toEqual([]);
    expect(fresh.trip.is_public).toBe(false);
  });
});
