// E-06 / UX-11 (docs/design/ux-ronda-4/heuristica-wcag22.md): the empty time field of a place showed only "--:--". The word
// "Time" now sits in it until it has a value or the focus; the field keeps its accessible name.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { accessOf } from '@/modules/collaboration';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountCityView } from '@/pages/trip-edit/views/cityView';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';
import { t } from '@/i18n';

const trip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'T', description: null, start_date: '2026-02-22', end_date: '2026-02-23',
  cover_image_url: null, is_public: false, public_slug: null,
  destinations: [{ id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-23', lat: 35, lng: 135, zoom_level: 12, order_index: 0, days: [] }],
});

function mount() {
  let n = 100;
  const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: n++ })) }) as unknown as EditorApi;
  const store = new EditorStore(trip(), api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  const ctx = {
    store, go: vi.fn(),
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew: false,
    createTrip: vi.fn(async () => {}), tripPageUrl: (id: string) => id, publicPageUrl: (s: string) => s,
    copyText: vi.fn(async () => true), highlight: vi.fn(), access: accessOf(null), confirmDeleteTrip: vi.fn(),
  } as unknown as ViewCtx;
  const dest = store.trip.destinations[0]!;
  store.addActivity(dest._key, '2026-02-22', { name: 'Kinkaku-ji' });
  const view = mountCityView(ctx, dest._key, '2026-02-22');
  document.body.append(view.el);
  return { view };
}

beforeEach(() => { document.body.innerHTML = ''; });

describe('time field word (E-06)', () => {
  it('an empty time shows the word, a value hides it; the field keeps its name', () => {
    mount();
    const time = document.querySelector<HTMLInputElement>('#activity-list [data-role="time"]')!;
    const box = time.closest('.te-act-time-box')!;
    expect(box.querySelector('.te-act-time-word')!.textContent).toBe(t('editor.act.timeWord'));
    expect(box.querySelector('.te-act-time-word')!.getAttribute('aria-hidden')).toBe('true');
    expect(time.getAttribute('aria-label')).toBe(t('editor.act.timeOptional'));
    expect(box.hasAttribute('data-empty')).toBe(true);
    time.value = '09:30';
    time.dispatchEvent(new Event('input'));
    expect(box.hasAttribute('data-empty')).toBe(false);
  });
  it('the CSS shows the word only while empty, unfocused and not typed', () => {
    const css = readFileSync(resolve(__dirname, '../src/styles/trip-edit-activity.css'), 'utf8');
    expect(css).toContain('.te-act-time-word { display: none; }');
    expect(css).toContain('.te-act-time-box[data-empty]:not(:focus-within):not(:has(.te-time-typed)) .te-act-time-word {');
    const reorder = readFileSync(resolve(__dirname, '../src/styles/trip-edit-reorder.css'), 'utf8');
    expect(reorder).toContain('.te-acts.is-reordering .te-act-time-box,');
  });
});
