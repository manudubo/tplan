import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('mock-token'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  login: vi.fn().mockResolvedValue(undefined),
  revalidateSession: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));

import { reorderActivities, updateTrip, versionFromEtag } from '@/api/client';
import { realBudgetApi, type BudgetApi, type BudgetState } from '@/api/budgetApi';
import { accessOf } from '@/modules/collaboration';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountBudgetView } from '@/pages/trip-edit/views/budgetView';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { BudgetExpense } from '@/modules/budgetSummary';
import type { ApiTrip } from '@/types';

// Audit 2026-12-12 SV-04: the trip itself, its budget (main currency and rates), each expense and the order of the places
// of a day carry a version. The app says which one it saw (If-Match) and keeps the one answered, so a change made in another
// tab is refused (409 stale_trip) instead of silently overwritten, and its own consecutive saves never conflict.

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  document.body.innerHTML = '';
});
afterEach(() => { vi.unstubAllGlobals(); });

const answer = (data: unknown, etag?: string) =>
  new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json', ...(etag ? { ETag: etag } : {}) } });

describe('the client', () => {
  it('a trip save sends If-Match when it has a version, and none without', async () => {
    fetchMock.mockImplementation(async () => answer({}));
    await updateTrip('3', { name: 'Kansai' }, 4);
    await updateTrip('3', { name: 'Kansai' });
    expect(fetchMock.mock.calls[0]![1].headers['If-Match']).toBe('"4"');
    expect(fetchMock.mock.calls[1]![1].headers['If-Match']).toBeUndefined();
  });

  it('a reorder sends the order version it saw and hands back the one the ETag answers', async () => {
    fetchMock.mockImplementation(async () => answer([], '"8"'));
    const seen: number[] = [];
    await reorderActivities('3', '10', '20', [2, 1], 7, (v) => seen.push(v));
    expect(fetchMock.mock.calls[0]![1].headers['If-Match']).toBe('"7"');
    expect(seen).toEqual([8]);
  });

  it('a budget rate write carries the budget version and reports the next one', async () => {
    fetchMock.mockImplementation(async () => answer({ currency: 'USD', rate_e8: 1, as_of: '2026-03-01' }, '"3"'));
    const seen: number[] = [];
    await realBudgetApi.setRate('3', 'USD', 1, '2026-03-01', 2, (v) => seen.push(v));
    await realBudgetApi.updateExpense('3', 9, { description: 'Late dinner' }, 5);
    expect(fetchMock.mock.calls[0]![1].headers['If-Match']).toBe('"2"');
    expect(seen).toEqual([3]);
    expect(fetchMock.mock.calls[1]![1].headers['If-Match']).toBe('"5"');
  });

  it('only a quoted number is a version: a cover hash or nothing is not', () => {
    expect(versionFromEtag('"12"')).toBe(12);
    expect(versionFromEtag('W/"12"')).toBe(12);
    expect(versionFromEtag('"a1b2c3d4e5f60718"')).toBeNull();
    expect(versionFromEtag(null)).toBeNull();
  });
});

const trip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'Japan', description: null, start_date: '2026-02-22', end_date: '2026-02-24',
  cover_image_url: null, is_public: false, public_slug: null, version: 5,
  destinations: [{
    id: '10', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24',
    lat: '35.01', lng: '135.76', zoom_level: 12, order_index: 0, version: 1,
    days: [{
      id: '20', date: '2026-02-22', label: null, color_hex: null, order_index: 0, version: 2, order_version: 7,
      activities: [
        { id: '30', name: 'Temple', lat: null, lng: null, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null, version: 1 },
        { id: '31', name: 'Market', lat: null, lng: null, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 1, time: null, version: 1 },
      ],
    }],
  }],
} as unknown as ApiTrip);

function editor() {
  let tripVersion = 5;
  const api = {
    updateTrip: vi.fn(async (_id: string, _data: unknown, sent?: number) => { tripVersion = (sent ?? tripVersion) + 1; return { version: tripVersion }; }),
    revokeTripShare: vi.fn(async () => { tripVersion += 1; return { is_public: false, public_slug: 'new', version: tripVersion }; }),
    updateDay: vi.fn(async () => ({ version: 3, order_version: 9 })),
    reorderActivities: vi.fn(async (_t: string, _d: string, _day: string, _ids: number[], sent?: number, onVersion?: (v: number) => void) => {
      onVersion?.((sent ?? 0) + 1);
      return [];
    }),
  };
  const queue = new SaveQueue({ retryDelaysMs: [] });
  const store = new EditorStore(trip(), api as unknown as EditorApi, queue, { debounceMs: 10, undoMs: 1000 });
  return { store, api, queue };
}

describe('the editor', () => {
  it('a trip save says which version it saw and keeps the answered one, so its next save is not stale', async () => {
    const { store, api, queue } = editor();
    store.patchTrip({ name: 'One' }, true);
    await queue.idle();
    store.patchTrip({ name: 'Two' }, true);
    await queue.idle();
    expect(api.updateTrip.mock.calls.map((c) => c[2])).toEqual([5, 6]);
    expect(store.trip.version).toBe(7);
  });

  it('revoking the share link keeps the bumped trip version', async () => {
    const { store, api, queue } = editor();
    await store.revokeShare();
    store.patchTrip({ name: 'After' }, true);
    await queue.idle();
    expect(api.updateTrip.mock.calls[0]![2]).toBe(6);
  });

  it('a drag sends the day order version and keeps the next one; a label save keeps what the server answered', async () => {
    const { store, api, queue } = editor();
    const day = store.trip.destinations[0]!.days[0]!;
    store.moveActivity(day.activities[1]!._key, 0);
    await queue.idle();
    expect(api.reorderActivities.mock.calls[0]![4]).toBe(7);
    expect(day.order_version).toBe(8);
    store.moveActivity(day.activities[1]!._key, 0);
    await queue.idle();
    expect(api.reorderActivities.mock.calls[1]![4]).toBe(8);
    store.patchDay(day._key, { label: 'Temples' });
    await new Promise((r) => setTimeout(r, 30));
    await queue.idle();
    expect(day.version).toBe(3);
    expect(day.order_version).toBe(9);
  });
});

function ctxFor(): ViewCtx {
  const api = new Proxy({}, { get: () => vi.fn(async () => ({})) }) as unknown as EditorApi;
  const store = new EditorStore({ ...trip(), id: '7', destinations: [] }, api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  return {
    store, go: vi.fn(), access: accessOf(null),
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew: false,
    createTrip: vi.fn(async () => {}),
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true), highlight: vi.fn(), confirmDeleteTrip: vi.fn(),
  };
}

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

describe('the budget view', () => {
  const expense: BudgetExpense = { id: 1, kind: 'actual', category: 'food', description: 'Taxi', amount_minor: 1250, currency: 'USD', paid_on: null, version: 4 };

  function budget(over: Partial<BudgetApi> = {}) {
    const api: BudgetApi = {
      getBudget: vi.fn(async (): Promise<BudgetState> => ({ base_currency: 'USD', rates: [{ currency: 'JPY', rate_e8: 660000, as_of: '2026-03-01' }], version: 3 })),
      setBaseCurrency: vi.fn(async () => ({ base_currency: 'EUR', rates: [], version: 4 })),
      setRate: vi.fn(async (_t, currency, rate_e8, as_of, _v, onVersion) => { onVersion?.(4); return { currency, rate_e8, as_of }; }),
      deleteRate: vi.fn(async () => undefined),
      listExpenses: vi.fn(async () => [expense]),
      createExpense: vi.fn(async () => expense),
      updateExpense: vi.fn(async (_t, id, d) => ({ ...expense, ...d, id, version: 5 })),
      deleteExpense: vi.fn(async () => undefined),
      ...over,
    };
    return api;
  }

  async function mount(api: BudgetApi) {
    const view = mountBudgetView(ctxFor(), { api, locale: 'en', today: () => '2026-03-01' });
    document.body.append(view.el);
    await flush();
  }

  it('a rate save and the next rate removal carry the budget version, the second one the version the first answered', async () => {
    const api = budget();
    await mount(api);
    $<HTMLInputElement>('#budget-rates input[type="text"], #budget-rates input:not([type="date"])').value = '0.0067';
    $<HTMLButtonElement>('#rate-save-JPY').click();
    await flush();
    expect((api.setRate as ReturnType<typeof vi.fn>).mock.calls[0]![4]).toBe(3);
    $<HTMLButtonElement>('#rate-remove-JPY').click();
    await flush();
    expect((api.deleteRate as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toBe(4);
  });

  it('an expense edit and delete carry the expense version', async () => {
    const api = budget();
    await mount(api);
    $<HTMLButtonElement>('#expense-list .btn-link').click();
    $<HTMLInputElement>('#expense-amount').value = '20';
    $<HTMLFormElement>('#expense-form').requestSubmit();
    await flush();
    expect((api.updateExpense as ReturnType<typeof vi.fn>).mock.calls[0]![3]).toBe(4);
    const del = [...document.querySelectorAll<HTMLButtonElement>('#expense-list .btn-link')].find((b) => b.textContent === 'Delete')!;
    del.click();
    await flush();
    expect((api.deleteExpense as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toBe(5);
  });

  it('a save refused as stale says so in words', async () => {
    const stale = Object.assign(new Error('stale'), { status: 409, code: 'stale_trip' });
    const api = budget({ updateExpense: vi.fn(async () => { throw stale; }) });
    await mount(api);
    $<HTMLButtonElement>('#expense-list .btn-link').click();
    $<HTMLInputElement>('#expense-amount').value = '20';
    $<HTMLFormElement>('#expense-form').requestSubmit();
    await flush();
    expect($('#expense-form').textContent).toContain('Someone else changed this trip. Reload to see their changes.');
  });
});
