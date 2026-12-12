import { accessOf } from '@/modules/collaboration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountCityView } from '@/pages/trip-edit/views/cityView';
import { mountRouteView } from '@/pages/trip-edit/views/routeView';
import { mountTripView } from '@/pages/trip-edit/views/tripView';
import type { TripFieldsInput, ViewCtx } from '@/pages/trip-edit/views/types';
import type { SearchScope } from '@/modules/placeScope';
import type { ApiTrip } from '@/types';
import type { SuggestionCandidate } from '@/modules/suggestions';

const mocks = vi.hoisted(() => ({ fetchCandidates: vi.fn() }));
vi.mock('@/modules/suggestions', async (orig) => ({
  ...(await orig<typeof import('@/modules/suggestions')>()),
  fetchSuggestionCandidates: mocks.fetchCandidates,
}));

const MADRID_DAY = '2026-02-23';

const trip = (over: Partial<ApiTrip> = {}, dest: Partial<ApiTrip['destinations'][number]> = {}): ApiTrip => ({
  id: '1', user_id: '1', name: 'Spain', description: null, start_date: '2026-02-22', end_date: '2026-02-26',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Madrid', country: 'España', start_date: '2026-02-22', end_date: '2026-02-24',
    lat: 40.4168, lng: -3.7038, zoom_level: 12, order_index: 0, days: [], ...dest,
  }],
  ...over,
});

function setup(t: ApiTrip = trip(), isNew = false) {
  let n = 100;
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const api = new Proxy({}, {
    get: (_t, name: string) => vi.fn(async (...args: unknown[]) => { calls.push({ name, args }); return { id: n++ }; }),
  }) as unknown as EditorApi;
  const store = new EditorStore(t, api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 5 });
  const scopes: Array<(() => SearchScope) | undefined> = [];
  const createTrip = vi.fn(async (_fields: TripFieldsInput) => {});
  const ctx: ViewCtx = {
    store, go: vi.fn(), access: accessOf(null),
    createSearch: (scope) => { scopes.push(scope); return new PlaceSearch({ search: async () => [], mode: 'direct' }); },
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew, createTrip,
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true), highlight: vi.fn(), confirmDeleteTrip: vi.fn(),
  };
  return { store, ctx, scopes, calls, createTrip };
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
const cand = (name: string, lat: number, lng: number): SuggestionCandidate => ({ name, lat, lng, description: `${name} desc`, imageUrl: null });
const cards = () => [...document.querySelectorAll('.te-suggestion-name')].map((e) => e.textContent);

beforeEach(() => { document.body.innerHTML = ''; mocks.fetchCandidates.mockReset(); mocks.fetchCandidates.mockResolvedValue(null); });
afterEach(() => { vi.restoreAllMocks(); });

describe('trip tab: choosing the trip countries', () => {
  it('shows the picker with the saved countries as chips', () => {
    const { ctx } = setup(trip({ countries: ['ES', 'PT'] }));
    document.body.append(mountTripView(ctx).el);
    expect([...document.querySelectorAll('.te-chip-text')].map((c) => c.textContent)).toEqual(['Spain (ES)', 'Portugal (PT)']);
    expect(document.querySelector('label[for="trip-countries"]')?.textContent).toBe('Countries of this trip');
    expect((document.getElementById('derived-countries') as HTMLElement).hidden).toBe(true);
  });

  it('an old trip with no chosen countries shows the destinations\' countries as the fallback', () => {
    const { ctx } = setup(trip());
    document.body.append(mountTripView(ctx).el);
    expect(document.querySelectorAll('.te-chip')).toHaveLength(0);
    const derived = document.getElementById('derived-countries') as HTMLElement;
    expect(derived.hidden).toBe(false);
    expect(derived.textContent).toContain('No country chosen');
    expect(derived.querySelector('.te-country-pill')?.textContent).toBe('Spain') // stored "España", shown in the UI language (UX-09);
  });

  it('picking a country saves it with the trip, uppercase ISO code; removing it saves the rest', async () => {
    const { ctx, calls } = setup(trip());
    document.body.append(mountTripView(ctx).el);
    const input = document.getElementById('trip-countries') as HTMLInputElement;
    input.value = 'portugal';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.name === 'updateTrip').at(-1)!.args[1]).toEqual({ countries: ['PT'] });
    expect((document.getElementById('derived-countries') as HTMLElement).hidden).toBe(true);
    document.querySelector<HTMLButtonElement>('button[aria-label="Remove Portugal"]')!.click();
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.name === 'updateTrip').at(-1)!.args[1]).toEqual({ countries: [] });
    expect((document.getElementById('derived-countries') as HTMLElement).hidden).toBe(false);
  });

  it('pressing Enter in the country box does not submit the trip form', () => {
    const { ctx, createTrip } = setup(trip({ name: 'Draft' }), true);
    document.body.append(mountTripView(ctx).el);
    const input = document.getElementById('trip-countries') as HTMLInputElement;
    input.value = 'xx';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(createTrip).not.toHaveBeenCalled();
  });

  it('a new trip sends the chosen countries when it is created, and none when nothing was chosen', async () => {
    const a = setup(trip({ name: 'Japan' }), true);
    document.body.append(mountTripView(a.ctx).el);
    const input = document.getElementById('trip-countries') as HTMLInputElement;
    input.value = 'japan';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    (document.getElementById('metadata-form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    expect(a.createTrip).toHaveBeenCalledWith(expect.objectContaining({ name: 'Japan', countries: ['JP'] }));

    document.body.innerHTML = '';
    const b = setup(trip({ name: 'Plain' }), true);
    document.body.append(mountTripView(b.ctx).el);
    (document.getElementById('metadata-form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const arg = b.createTrip.mock.calls[0]![0];
    expect('countries' in arg).toBe(false);
  });
});

describe('route view: destination search scope', () => {
  const scopeOf = (scopes: Array<(() => SearchScope) | undefined>) => scopes[0]!();

  it('is restricted to the chosen countries', () => {
    const { ctx, scopes } = setup(trip({ countries: ['ES', 'PT'] }));
    mountRouteView(ctx);
    expect(scopeOf(scopes)).toEqual({ center: null, cityName: '', countrycodes: ['ES', 'PT'] });
  });

  it('falls back to the countries of the stops (Spanish names resolve) when none were chosen', () => {
    const { ctx, scopes } = setup(trip());
    mountRouteView(ctx);
    expect(scopeOf(scopes).countrycodes).toEqual(['ES']);
  });

  it('is unrestricted when nothing is known: no countries, no stops', () => {
    const { ctx, scopes } = setup(trip({}, { country: '' }));
    mountRouteView(ctx);
    expect(scopeOf(scopes).countrycodes).toEqual([]);
    const { ctx: c2, scopes: s2 } = setup(trip({ destinations: [] }));
    mountRouteView(c2);
    expect(scopeOf(s2).countrycodes).toEqual([]);
  });

  it('follows the countries as they change, without remounting', () => {
    const { ctx, scopes, store } = setup(trip());
    mountRouteView(ctx);
    store.patchTrip({ countries: ['FR'] });
    expect(scopeOf(scopes).countrycodes).toEqual(['FR']);
  });

  it('says where it searches, and says nothing when the search is unrestricted', () => {
    const chosen = setup(trip({ countries: ['ES', 'PT'] }));
    document.body.append(mountRouteView(chosen.ctx).el);
    expect(document.getElementById('dest-scope-hint')!.hidden).toBe(false);
    expect(document.getElementById('dest-scope-hint')!.textContent).toContain('Searching in Spain and Portugal');
    document.body.innerHTML = '';
    const none = setup(trip({ destinations: [] }));
    document.body.append(mountRouteView(none.ctx).el);
    expect(document.getElementById('dest-scope-hint')!.hidden).toBe(true);
  });
});

describe('city view: place search scope', () => {
  it('centres the 400 km limit on the stop and carries the trip countries for the no-coordinates fallback', () => {
    const { ctx, scopes } = setup(trip({ countries: ['ES'] }));
    mountCityView(ctx, ctx.store.trip.destinations[0]!._key, MADRID_DAY);
    const act = scopes.find((s) => s && s().center)!;
    expect(act()).toEqual({ center: { lat: 40.4168, lng: -3.7038 }, cityName: 'Madrid', countrycodes: ['ES'] });
  });

  it('a stop without coordinates has no centre: the search falls back to the trip countries', () => {
    const { ctx, scopes } = setup(trip({ countries: ['ES'] }, { lat: null, lng: null }));
    mountCityView(ctx, ctx.store.trip.destinations[0]!._key, MADRID_DAY);
    const all = scopes.filter((s): s is () => SearchScope => !!s).map((s) => s());
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual({ center: null, cityName: 'Madrid', countrycodes: ['ES'] });
  });
});

describe('city view: adding a place fills the Google Maps link', () => {
  async function add(search: { name: string; lat?: number; lng?: number }) {
    const { ctx, calls } = setup(trip({}, { country: 'Spain' }));
    const view = mountCityView(ctx, ctx.store.trip.destinations[0]!._key, MADRID_DAY);
    document.body.append(view.el);
    const box = document.getElementById('act-search') as HTMLInputElement;
    return { ctx, calls, box, view, search };
  }

  it('a free-text place gets "name, city" as its Maps search', async () => {
    const { ctx, box, calls } = await add({ name: 'Tapas' });
    box.value = 'Tapas';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('#act-search-list .place-option--free')!.click();
    const act = ctx.store.trip.destinations[0]!.days[0]!.activities[0]!;
    expect(act.name).toBe('Tapas');
    expect(act.maps_url).toBe('https://www.google.com/maps/search/?api=1&query=Tapas%2C%20Madrid');
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.some((c) => c.name === 'createActivity')).toBe(true);
  });

  it('a pasted Google Maps link wins over the generated one', async () => {
    const { ctx, box } = await add({ name: 'x' });
    box.value = 'https://www.google.com/maps/place/Retiro+Park/@40.4153,-3.6844,17z';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('#act-search-list .place-option')!.click();
    const act = ctx.store.trip.destinations[0]!.days[0]!.activities[0]!;
    expect(act.maps_url).toBe('https://www.google.com/maps/place/Retiro+Park/@40.4153,-3.6844,17z');
    expect(act.name).toBe('Retiro Park');
  });
});

describe('city view: suggestions', () => {
  const ten = Array.from({ length: 10 }, (_, i) => cand(`Sight ${String.fromCharCode(65 + i)}`, 40.4 + i * 0.05, -3.7));

  async function mount(candidates: SuggestionCandidate[] | null, t: ApiTrip = trip()) {
    mocks.fetchCandidates.mockResolvedValue(candidates);
    const s = setup(t);
    const view = mountCityView(s.ctx, s.ctx.store.trip.destinations[0]!._key, MADRID_DAY);
    document.body.append(view.el);
    s.store.subscribe((e) => view.update(e)); // what the editor shell does
    await flush();
    return { ...s, view };
  }

  it('shows exactly three cards when there are at least three candidates', async () => {
    await mount(ten);
    expect(cards()).toEqual(['Sight A', 'Sight B', 'Sight C']);
    expect((document.querySelector('.te-suggestions') as HTMLElement).hidden).toBe(false);
  });

  it('asks for the stop\'s coordinates', async () => {
    await mount(ten);
    expect(mocks.fetchCandidates).toHaveBeenCalledWith({ lat: 40.4168, lng: -3.7038, city: 'Madrid' });
  });

  it('adding a card replaces it with the next candidate, without asking the server again', async () => {
    await mount(ten);
    document.querySelectorAll<HTMLElement>('.te-suggestion-add')[0]!.click();
    expect(cards()).toEqual(['Sight B', 'Sight C', 'Sight D']);
    document.querySelectorAll<HTMLElement>('.te-suggestion-add')[2]!.click();
    expect(cards()).toEqual(['Sight B', 'Sight C', 'Sight E']);
    expect(mocks.fetchCandidates).toHaveBeenCalledTimes(1);
  });

  it('the added suggestion lands on the selected day with its coordinates and a Maps search link', async () => {
    const { ctx } = await mount(ten);
    document.querySelectorAll<HTMLElement>('.te-suggestion-add')[0]!.click();
    const act = ctx.store.trip.destinations[0]!.days.find((d) => d.date === MADRID_DAY)!.activities[0]!;
    expect(act).toMatchObject({ name: 'Sight A', lat: 40.4, lng: -3.7 });
    expect(act.maps_url).toBe('https://www.google.com/maps/search/?api=1&query=Sight%20A%2C%20Madrid');
  });

  it('never suggests a place already planned on ANY day of the stop (name or within 150 m)', async () => {
    const planned = trip({}, {
      days: [
        { id: '9', date: '2026-02-22', label: null, color_hex: null, order_index: 0, activities: [
          { id: '1', name: 'sight a', lat: null, lng: null, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null },
          { id: '2', name: 'Somewhere else', lat: '40.45', lng: '-3.7', notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 1, time: null },
        ] },
      ],
    });
    await mount(ten, planned);
    expect(cards()).toEqual(['Sight C', 'Sight D', 'Sight E']);
  });

  it('a place added by search or by hand removes the matching card too', async () => {
    const { ctx } = await mount(ten);
    ctx.store.addActivity(ctx.store.trip.destinations[0]!._key, MADRID_DAY, { name: 'SIGHT B', lat: null, lng: null, maps_url: null });
    // the view re-renders on the store event
    expect(cards()).toEqual(['Sight A', 'Sight C', 'Sight D']);
  });

  it('fewer than three left: shows what is left; none left: hides the panel', async () => {
    await mount(ten.slice(0, 2));
    expect(cards()).toEqual(['Sight A', 'Sight B']);
    document.querySelectorAll<HTMLElement>('.te-suggestion-add')[0]!.click();
    document.querySelectorAll<HTMLElement>('.te-suggestion-add')[0]!.click();
    expect((document.querySelector('.te-suggestions') as HTMLElement).hidden).toBe(true);
  });

  it('a failed fetch hides the panel', async () => {
    await mount(null);
    expect((document.querySelector('.te-suggestions') as HTMLElement).hidden).toBe(true);
    expect(cards()).toEqual([]);
  });

  it('an empty answer hides the panel', async () => {
    await mount([]);
    expect((document.querySelector('.te-suggestions') as HTMLElement).hidden).toBe(true);
  });

  it('a late answer after the view was left changes nothing and throws nothing', async () => {
    let resolve!: (v: SuggestionCandidate[]) => void;
    mocks.fetchCandidates.mockReturnValue(new Promise((r) => { resolve = r; }));
    const s = setup();
    const view = mountCityView(s.ctx, s.ctx.store.trip.destinations[0]!._key, MADRID_DAY);
    document.body.append(view.el);
    view.destroy();
    resolve(ten);
    await flush();
    expect(cards()).toEqual([]);
  });
});
