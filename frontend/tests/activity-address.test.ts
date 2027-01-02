// The address of a place (0044, roadmap v5 print gap): typed in the place's Details, saved with the place (create and
// PATCH), and given back in the field when the row is opened again.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { signal } from '@/pages/trip-edit/signals';
import { buildActivityRow, updateActivityRow } from '@/pages/trip-edit/views/activityRow';
import { setLocale } from '@/i18n/locale';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import type { ApiActivity, ApiTrip } from '@/types';

const serverTrip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'Lisbon', description: null, start_date: '2027-05-01', end_date: '2027-05-03',
  cover_image_url: null, is_public: false, public_slug: null, version: 3,
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Lisbon', country: 'Portugal', start_date: '2027-05-01', end_date: '2027-05-03', lat: 38.72, lng: -9.14,
    zoom_level: 12, order_index: 0, version: 3, days: [],
  }],
} as unknown as ApiTrip);

function setup() {
  let n = 100;
  const api = {
    createDay: vi.fn(async () => ({ id: n++, version: 1, order_version: 1 })),
    createActivity: vi.fn(async () => ({ id: n++, version: 1 })),
    updateActivity: vi.fn(async (..._a: unknown[]) => ({ version: 2 })),
  };
  const queue = new SaveQueue({ retryDelaysMs: [] });
  const store = new EditorStore(serverTrip(), api as unknown as EditorApi, queue, { debounceMs: 10, undoMs: 10 });
  return { store, queue, api };
}

describe('the address of a place in the editor store', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('a new place with an address sends it in the create; one without sends no address field', async () => {
    const { store, queue, api } = setup();
    const dest = store.trip.destinations[0]!;
    store.addActivity(dest._key, '2027-05-01', { name: 'Time Out Market', address: 'Av. 24 de Julho 49' });
    store.addActivity(dest._key, '2027-05-01', { name: 'Belem' });
    await queue.idle();
    const bodies = api.createActivity.mock.calls.map((c) => (c as unknown[])[3] as Record<string, unknown>);
    expect(bodies[0]).toMatchObject({ name: 'Time Out Market', address: 'Av. 24 de Julho 49' });
    expect(bodies[1]).not.toHaveProperty('address');
  });

  it('an edit of the address is a PATCH of that field alone', async () => {
    const { store, queue, api } = setup();
    const dest = store.trip.destinations[0]!;
    const act = store.addActivity(dest._key, '2027-05-01', { name: 'Tram 28' })!;
    await queue.idle();
    store.patchActivity(act._key, { address: 'Praça Martim Moniz' });
    await vi.advanceTimersByTimeAsync(50);
    await queue.idle();
    expect(api.updateActivity.mock.calls.at(-1)![4]).toEqual({ address: 'Praça Martim Moniz' });
    store.patchActivity(act._key, { address: null });
    await vi.advanceTimersByTimeAsync(50);
    await queue.idle();
    expect(api.updateActivity.mock.calls.at(-1)![4]).toEqual({ address: null });
  });
});

describe('the Address field in the place Details', () => {
  beforeEach(() => setLocale('en'));

  function rowWith(address: string | null) {
    const a = { id: 'a1', name: 'Tram 28', lat: null, lng: null, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null, address, _key: 'a1' } as ApiActivity & { _key: string };
    const patchActivity = vi.fn((_k: string, f: Partial<ApiActivity>) => Object.assign(a, f));
    const store = { locate: () => ({ act: a }), rowSignal: () => signal(0), patchActivity } as unknown as Parameters<typeof buildActivityRow>[0]['store'];
    const ctx = { store, createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }), highlight: () => {} } as unknown as Parameters<typeof buildActivityRow>[0];
    const li = buildActivityRow(ctx, 'a1');
    document.body.appendChild(li);
    updateActivityRow(li, { act: a, index: 0, count: 1, moveTargets: [], label: '1', color: '#ff3b30' });
    li.querySelector<HTMLButtonElement>('[data-role="toggle"]')!.click();
    const input = li.querySelector<HTMLInputElement>('[data-role="address"]')!;
    return { li, input, patchActivity };
  }

  it('is labelled, shows the saved address and limits the length to the server rule', () => {
    const { li, input } = rowWith('Praça Martim Moniz');
    expect(input.value).toBe('Praça Martim Moniz');
    expect(input.maxLength).toBe(500);
    expect(li.querySelector(`label[for="${input.id}"]`)?.textContent).toContain('Address');
    li.remove();
  });

  it('typing saves the trimmed address; clearing it saves null', () => {
    const { li, input, patchActivity } = rowWith(null);
    input.value = '  Rua Augusta 24  ';
    input.dispatchEvent(new Event('input'));
    expect(patchActivity).toHaveBeenLastCalledWith('a1', { address: 'Rua Augusta 24' });
    input.value = '   ';
    input.dispatchEvent(new Event('input'));
    expect(patchActivity).toHaveBeenLastCalledWith('a1', { address: null });
    li.remove();
  });
});
