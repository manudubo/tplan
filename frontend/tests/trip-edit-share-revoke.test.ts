import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountShareView } from '@/pages/trip-edit/views/shareView';
import { publishedPreview, previewSummary } from '@/pages/trip-edit/sharePreview';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import { accessOf } from '@/modules/collaboration';
import type { ApiTrip } from '@/types';

const trip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'T', description: 'Spring', start_date: '2026-02-22', end_date: '2026-02-24',
  cover_image_url: null, is_public: true, public_slug: 'old-slug',
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24',
    lat: 35, lng: 135, zoom_level: 12, order_index: 0,
    hotel: { id: '8', name: 'Ryokan', lat: 35, lng: 135, check_in_date: null, check_out_date: null, url: 'https://hotel.example/booking?ref=ABC123' },
    days: [{
      id: '6', date: '2026-02-22', label: null, color_hex: null, order_index: 0,
      activities: [
        { id: '7', name: 'Fushimi Inari', lat: 35, lng: 135, notes: 'Call +81 90 0000 0000', is_optional: false, is_generic: false, maps_url: 'https://maps.example/p?q=1', order_index: 0, time: null },
        { id: '9', name: 'Walk', lat: null, lng: null, notes: '  ', is_optional: false, is_generic: true, maps_url: null, order_index: 1, time: null },
      ],
    }],
  }],
});

function setup(revoke: () => Promise<Partial<ApiTrip>>) {
  const api = {
    revokeTripShare: vi.fn(revoke),
    updateTrip: vi.fn(async () => ({})),
  } as unknown as EditorApi;
  const store = new EditorStore(trip(), api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  const ctx: ViewCtx = {
    store, access: accessOf({}), go: vi.fn(),
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew: false,
    createTrip: vi.fn(async () => {}),
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true),
    highlight: vi.fn(),
    confirmDeleteTrip: vi.fn(),
  };
  return { store, ctx, api: api as unknown as { revokeTripShare: ReturnType<typeof vi.fn> } };
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { vi.restoreAllMocks(); });

describe('published preview (DP-02)', () => {
  it('lists notes and URLs as typed, with where they sit, and skips blanks', () => {
    const { store } = setup(async () => ({}));
    const p = publishedPreview(store.trip);
    expect(p.notes).toEqual([{ where: 'Fushimi Inari, Kyoto, 2026-02-22', kind: 'note', text: 'Call +81 90 0000 0000' }]);
    expect(p.links.map((l) => [l.where, l.text])).toEqual([
      ['Hotel in Kyoto', 'https://hotel.example/booking?ref=ABC123'],
      ['Fushimi Inari, Kyoto, 2026-02-22', 'https://maps.example/p?q=1'],
    ]);
    expect(previewSummary(p)).toBe('1 destination, 2 places, 1 hotel, 1 note and 2 links would be visible to anyone with the link.');
  });
});

describe('share view: preview and stopping (F8, PRD-03)', () => {
  it('shows the preview as text (never markup), also while the trip is private', () => {
    const { store, ctx } = setup(async () => ({}));
    store.trip.is_public = false;
    store.trip.destinations[0]!.days[0]!.activities[0]!.notes = '<img src=x onerror=alert(1)>';
    const view = mountShareView(ctx);
    document.body.append(view.el);
    const list = $('share-preview-list');
    expect(list.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(list.querySelector('img')).toBeNull();
    expect(list.querySelector('a')).toBeNull();
    expect($('share-preview-summary').textContent).toContain('1 note');
  });

  it('PRD-03: a private trip shows no stop or revoke action at all', () => {
    const { store, ctx } = setup(async () => ({}));
    store.trip.is_public = false;
    store.trip.public_slug = null;
    const view = mountShareView(ctx);
    document.body.append(view.el);
    expect($('stop-sharing').hidden).toBe(true);
    expect($('stop-sharing-foot').hidden).toBe(true);
    expect($('stop-sharing-confirm-box').hidden).toBe(true);
    expect(document.getElementById('revoke-link')).toBeNull();
    expect(view.el.textContent).not.toMatch(/revoke/i);
  });

  it('PRD-03: a public trip has exactly one way to stop sharing, besides the switch', () => {
    const { ctx } = setup(async () => ({}));
    const view = mountShareView(ctx);
    document.body.append(view.el);
    const visible = [...view.el.querySelectorAll<HTMLButtonElement>('button')].filter((b) => !b.hidden && !b.closest('[hidden]'));
    const stops = visible.filter((b) => /stop sharing|revoke/i.test(b.textContent ?? ''));
    expect(stops.map((b) => b.id)).toEqual(['stop-sharing']);
    expect($('stop-sharing').textContent).toBe('Stop sharing…');
    expect($($('stop-sharing').getAttribute('aria-describedby')!).textContent).toMatch(/stops working for good/);
  });

  it('stopping needs a confirm step; Cancel changes nothing and returns focus', () => {
    const { ctx, api } = setup(async () => ({}));
    const view = mountShareView(ctx);
    document.body.append(view.el);
    expect($('stop-sharing-confirm-box').hidden).toBe(true);
    $('stop-sharing').click();
    expect($('stop-sharing-confirm-box').hidden).toBe(false);
    expect($('stop-sharing').hidden).toBe(true);
    expect(document.activeElement).toBe($('stop-sharing-cancel'));
    view.update({ kind: 'trip' }); // a store update while the question is open keeps it open
    expect($('stop-sharing').hidden).toBe(true);
    $('stop-sharing-cancel').click();
    expect($('stop-sharing-confirm-box').hidden).toBe(true);
    expect(document.activeElement).toBe($('stop-sharing'));
    expect(api.revokeTripShare).not.toHaveBeenCalled();
  });

  it('confirming stops sharing at once: trip private, new slug, no link, no stop action, message in a status region', async () => {
    const { store, ctx, api } = setup(async () => ({ is_public: false, public_slug: 'new-slug' }));
    const view = mountShareView(ctx);
    document.body.append(view.el);
    expect(($('public-link') as HTMLInputElement).value).toBe('https://x/trip.html?slug=old-slug');
    $('stop-sharing').click();
    $('stop-sharing-confirm').click();
    await tick();
    expect(api.revokeTripShare).toHaveBeenCalledWith('1');
    expect(store.trip).toMatchObject({ is_public: false, public_slug: 'new-slug' });
    expect(($('trip-public') as HTMLInputElement).checked).toBe(false);
    expect($('public-link').closest('.te-link-row')!.hasAttribute('hidden')).toBe(true);
    expect($('stop-sharing').hidden).toBe(true);
    expect($('stop-sharing-status').getAttribute('role')).toBe('status');
    expect($('stop-sharing-status').textContent).toContain('Sharing stopped');
    expect($('stop-sharing-foot').hidden).toBe(false); // only to keep the status line readable
    expect($('stop-sharing-confirm-box').hidden).toBe(true);
    expect(document.activeElement).toBe($('trip-public'));
    // Sharing again shows the NEW address only, and the old status goes away.
    const box = $('trip-public') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    store.trip.public_slug = 'new-slug';
    view.update({ kind: 'trip' });
    expect(($('public-link') as HTMLInputElement).value).toBe('https://x/trip.html?slug=new-slug');
    expect($('stop-sharing-status').textContent).toBe('');
    expect($('stop-sharing').hidden).toBe(false);
  });

  it('a failed stop says so in words and leaves the trip as it was', async () => {
    const { store, ctx } = setup(async () => { throw new Error('boom'); });
    const view = mountShareView(ctx);
    document.body.append(view.el);
    $('stop-sharing').click();
    $('stop-sharing-confirm').click();
    await tick();
    expect($('stop-sharing-status').textContent).toContain('Could not stop sharing');
    expect(store.trip).toMatchObject({ is_public: true, public_slug: 'old-slug' });
    expect(($('stop-sharing-confirm') as HTMLButtonElement).disabled).toBe(false);
    expect($('stop-sharing').hidden).toBe(false);
    expect(document.activeElement).toBe($('stop-sharing'));
  });
});
