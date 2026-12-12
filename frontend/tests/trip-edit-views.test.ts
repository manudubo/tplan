import { accessOf } from '@/modules/collaboration';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountCityView } from '@/pages/trip-edit/views/cityView';
import { mountRouteView } from '@/pages/trip-edit/views/routeView';
import { mountShareView } from '@/pages/trip-edit/views/shareView';
import { describeBanner, describeStatus } from '@/pages/trip-edit/status';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

const trip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'T', description: null, start_date: '2026-02-22', end_date: '2026-02-24',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [{ id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24', lat: 35, lng: 135, zoom_level: 12, order_index: 0, days: [] }],
});

function setup() {
  let n = 100;
  const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: n++ })) }) as unknown as EditorApi;
  const store = new EditorStore(trip(), api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  const go = vi.fn();
  const ctx: ViewCtx = {
    store, go,
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew: false,
    createTrip: vi.fn(async () => {}),
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true),
    highlight: vi.fn(),
    access: accessOf(null),
    confirmDeleteTrip: vi.fn(),
  };
  return { store, ctx, go };
}

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { vi.restoreAllMocks(); });

describe('city view', () => {
  it('shows a chip per date, adds places to the selected day, renders hostile names as text', () => {
    const { store, ctx } = setup();
    const dest = store.trip.destinations[0]!;
    const view = mountCityView(ctx, dest._key, null);
    document.body.append(view.el);
    expect(document.querySelectorAll('#day-chips .day-btn')).toHaveLength(3);
    expect(document.getElementById('activities-empty')!.hidden).toBe(false);

    const evil = '<img src=x onerror=alert(1)>';
    store.addActivity(dest._key, '2026-02-22', { name: evil, lat: 35, lng: 135 });
    view.update({ kind: 'structure' });
    const rows = document.querySelectorAll('#activity-list > li');
    expect(rows).toHaveLength(1);
    expect((rows[0]!.querySelector('[data-role="name"]') as HTMLInputElement).value).toBe(evil);
    expect(document.querySelector('#activity-list img')).toBeNull();
    expect(document.querySelector('#day-chips .day-btn.active .te-day-count')!.textContent).toBe('1');
  });

  it('"Move to day" select lists the other days by name and moves the place', () => {
    const { store, ctx } = setup();
    const dest = store.trip.destinations[0]!;
    const act = store.addActivity(dest._key, '2026-02-22', { name: 'Fushimi Inari' })!;
    const view = mountCityView(ctx, dest._key, '2026-02-22');
    document.body.append(view.el);
    const select = document.querySelector('#activity-list [data-role="move-day"]') as HTMLSelectElement;
    expect(select.getAttribute('aria-label')).toBe('Move Fushimi Inari to another day');
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['', '2026-02-23', '2026-02-24']);
    expect(select.options[1]!.textContent).toMatch(/day 2/i);

    select.value = '2026-02-24';
    select.dispatchEvent(new Event('change'));
    view.update({ kind: 'structure' });
    expect(dest.days.find((d) => d.date === '2026-02-24')!.activities).toEqual([act]);
    expect(dest.days.find((d) => d.date === '2026-02-22')!.activities).toEqual([]);
    expect(document.getElementById('activities-empty')!.hidden).toBe(false);
  });

  it('refuses an empty name inline and does not save it', () => {
    const { store, ctx } = setup();
    const dest = store.trip.destinations[0]!;
    const act = store.addActivity(dest._key, '2026-02-22', { name: 'A' })!;
    const view = mountCityView(ctx, dest._key, '2026-02-22');
    document.body.append(view.el);
    const name = document.querySelector('[data-role="name"]') as HTMLInputElement;
    name.value = '  ';
    name.dispatchEvent(new Event('input'));
    expect(document.querySelector('[data-role="name-error"]')!.textContent).toMatch(/Name this place/);
    expect(act.name).toBe('A');
    name.dispatchEvent(new Event('blur'));
    expect(name.value).toBe('A');
  });

  it('a city without dates asks for them and hides the composer', () => {
    const { store, ctx } = setup();
    store.patchDestination(store.trip.destinations[0]!._key, { start_date: null, end_date: null }, true);
    const view = mountCityView(ctx, store.trip.destinations[0]!._key, null);
    document.body.append(view.el);
    expect(document.getElementById('no-dates')!.hidden).toBe(false);
    expect(document.getElementById('day-panel')!.hidden).toBe(true);
  });

  it('a missing destination offers the way back', () => {
    const { ctx, go } = setup();
    const view = mountCityView(ctx, 'nope', null);
    document.body.append(view.el);
    (view.el.querySelector('button') as HTMLButtonElement).click();
    expect(go).toHaveBeenCalledWith({ step: 'route' });
  });
});

describe('drop a pin hint is pointer-aware', () => {
  function mountPicking(coarse: boolean) {
    const { ctx, store } = setup();
    vi.spyOn(window, 'matchMedia').mockImplementation(((q: string) => ({ matches: coarse && q === '(pointer: coarse)', media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia);
    let on = false;
    ctx.isPicking = () => on;
    ctx.pickOnMap = vi.fn((cb) => { on = cb !== null; });
    const view = mountCityView(ctx, store.trip.destinations[0]!._key, null);
    document.body.append(view.el);
    (document.getElementById('pick-pin') as HTMLButtonElement).click();
    return { ctx, view };
  }

  it('touch: says Tap and offers a 44px-class Cancel button that stops picking', () => {
    const { ctx } = mountPicking(true);
    expect(document.getElementById('pick-hint')!.hidden).toBe(false);
    expect(document.getElementById('pick-hint-text')!.textContent).toBe('Tap the map to drop the pin. Tap Cancel to stop.');
    const cancel = document.getElementById('pick-hint-cancel') as HTMLButtonElement;
    expect(cancel.hidden).toBe(false);
    cancel.click();
    expect(ctx.pickOnMap).toHaveBeenLastCalledWith(null);
    expect(document.getElementById('pick-hint')!.hidden).toBe(true);
  });

  it('fine pointer: keeps the Click / Esc wording and no Cancel button', () => {
    mountPicking(false);
    expect(document.getElementById('pick-hint-text')!.textContent).toBe('Click the map to drop a pin. Press Esc to cancel.');
    expect((document.getElementById('pick-hint-cancel') as HTMLButtonElement).hidden).toBe(true);
  });
});

describe('route view', () => {
  it('stops without dates keep a handle and arrows (only among themselves); dated stops lose them when dated', () => {
    const { store, ctx } = setup();
    const nd = { start_date: null, end_date: null };
    const a = store.addDestination({ name: 'Osaka', country: 'Japan', lat: null, lng: null }, nd);
    const b = store.addDestination({ name: 'Nara', country: 'Japan', lat: null, lng: null }, nd);
    const view = mountRouteView(ctx);
    document.body.append(view.el);
    const rows = [...document.querySelectorAll<HTMLElement>('#destinations-list > li')];
    expect(rows).toHaveLength(3);
    expect(rows[0]!.querySelector('[data-role="grip"], [data-role="up"], [data-role="down"]')).toBeNull();
    expect(rows[1]!.querySelector('[data-role="grip"]')).not.toBeNull();
    expect((rows[1]!.querySelector('[data-role="up"]') as HTMLButtonElement).disabled).toBe(true);
    expect((rows[1]!.querySelector('[data-role="down"]') as HTMLButtonElement).disabled).toBe(false);
    expect((rows[2]!.querySelector('[data-role="down"]') as HTMLButtonElement).disabled).toBe(true);
    (rows[2]!.querySelector('[data-role="up"]') as HTMLButtonElement).click();
    view.update({ kind: 'structure' });
    expect([...document.querySelectorAll('.te-dest-name')].map((e) => e.textContent)).toEqual(['Kyoto', 'Nara', 'Osaka']);
    // dating a stop takes its handle away
    store.patchDestination(a._key, { start_date: '2026-02-24', end_date: '2026-02-25' });
    view.update({ kind: 'structure' });
    expect(document.querySelectorAll('[data-role="grip"]')).toHaveLength(1);
    expect(b.order_index).toBe(2);
    expect(document.getElementById('destinations-order-hint')!.textContent).toContain('without dates');
    view.destroy();
  });

  it('lists destinations numbered, offers no reorder for a dated stop and deletes with undo available', () => {
    const { store, ctx } = setup();
    const view = mountRouteView(ctx);
    document.body.append(view.el);
    expect(document.querySelectorAll('#destinations-list > li')).toHaveLength(1);
    expect(document.querySelector('.te-num')!.textContent).toBe('1');
    expect(document.querySelector('[data-role="up"], [data-role="down"], [data-role="grip"]')).toBeNull();
    expect(document.querySelector('.te-edit-days-btn')!.textContent).toBe('Add places');
    expect(document.querySelector('.te-edit-days-btn')!.getAttribute('aria-label')).toBe('Add places to Kyoto');
    expect(document.getElementById('destinations-order-hint')!.textContent).toContain('change its dates');
    const undo = vi.fn();
    store.onUndo(undo);
    (document.querySelector('[data-role="delete"]') as HTMLButtonElement).click();
    view.update({ kind: 'structure' });
    expect(document.getElementById('destinations-empty')!.hidden).toBe(false);
    expect(undo).toHaveBeenCalledWith({ label: 'Kyoto' });
    store.undoDelete();
    view.update({ kind: 'structure' });
    expect(document.querySelectorAll('#destinations-list > li')).toHaveLength(1);
  });
});

describe('share view', () => {
  it('toggling public saves at once and shows the link once the slug exists', () => {
    const { store, ctx } = setup();
    const view = mountShareView(ctx);
    document.body.append(view.el);
    expect(document.getElementById('public-link')!.closest('.te-link-row')!.hasAttribute('hidden')).toBe(true);
    const box = document.getElementById('trip-public') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(store.trip.is_public).toBe(true);
    store.trip.public_slug = 'abc';
    view.update({ kind: 'trip' });
    expect((document.getElementById('public-link') as HTMLInputElement).value).toBe('https://x/trip.html?slug=abc');
  });

  it('Stop sharing appears only while public; turning the switch off makes the trip private and drops the old link at once (F8, PRD-03)', () => {
    const { store, ctx } = setup();
    const view = mountShareView(ctx);
    document.body.append(view.el);
    const stop = document.getElementById('stop-sharing') as HTMLButtonElement;
    expect(stop.hidden).toBe(true);

    store.trip.is_public = true;
    store.trip.public_slug = 'old-link';
    view.update({ kind: 'trip' });
    expect(stop.hidden).toBe(false);
    expect(stop.textContent).toBe('Stop sharing…'); // asks first: trip-edit-share-revoke.test.ts covers the confirmation
    expect(document.getElementById(stop.getAttribute('aria-describedby')!)!.textContent).toMatch(/stops working for good/);
    expect((document.getElementById('public-link') as HTMLInputElement).value).toContain('old-link');

    const box = document.getElementById('trip-public') as HTMLInputElement;
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    expect(store.trip.is_public).toBe(false);
    expect(store.trip.public_slug).toBeNull();
    expect(stop.hidden).toBe(true);
    expect(document.getElementById('public-link')!.closest('.te-link-row')!.hasAttribute('hidden')).toBe(true);
    expect(document.getElementById('trip-public-hint')!.textContent).toMatch(/new link/);
  });

  it('sharing again never shows the previous address while the new one is being made (F8)', () => {
    const { store, ctx } = setup();
    store.trip.public_slug = 'revoked';
    const view = mountShareView(ctx);
    document.body.append(view.el);
    const box = document.getElementById('trip-public') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    expect(store.trip.public_slug).toBeNull();
    expect((document.getElementById('public-link') as HTMLInputElement).value).toBe('');
    expect(document.getElementById('trip-public-hint')!.textContent).toMatch(/Creating your link/);
  });

  it('the checklist says what is missing', () => {
    const { ctx } = setup();
    const view = mountShareView(ctx);
    document.body.append(view.el);
    expect(document.getElementById('share-checklist')!.textContent).toContain('Add a place to visit');
  });
});

describe('status wording', () => {
  const snap = (over = {}) => ({ status: 'idle' as const, pending: 0, lastSavedAt: null, error: null, issues: [], ...over });
  it('describes every state', () => {
    expect(describeStatus(snap()).state).toBe('idle');
    expect(describeStatus(snap({ lastSavedAt: 1 })).text).toBe('Saved');
    expect(describeStatus(snap({ lastSavedAt: 1 }), true).state).toBe('saving');
    expect(describeStatus(snap({ status: 'saving' })).state).toBe('saving');
    expect(describeStatus(snap({ status: 'offline' })).state).toBe('offline');
    expect(describeStatus(snap({ status: 'error', error: { kind: 'transient', message: 'x', willRetry: true } })).state).toBe('error');
  });
  it('banners: error (no retry on auth), offline, issues, none', () => {
    expect(describeBanner(snap())).toBeNull();
    expect(describeBanner(snap({ status: 'error', error: { kind: 'transient', message: 'down.', willRetry: true } }))).toMatchObject({ kind: 'error', retry: true, detail: 'down. Trying again…' });
    expect(describeBanner(snap({ status: 'error', error: { kind: 'auth', message: 'expired', willRetry: false } }))!.retry).toBe(false);
    expect(describeBanner(snap({ status: 'error', error: { kind: 'verify', message: 'v', willRetry: false } }))!.title).toMatch(/Verify/);
    expect(describeBanner(snap({ status: 'offline' }))!.kind).toBe('offline');
    expect(describeBanner(snap({ issues: [{ label: 'Add X', message: 'no' }, { label: 'b', message: 'c' }] }))).toMatchObject({ kind: 'issues', reload: true, detail: expect.stringContaining('and 1 more') });
  });
});
