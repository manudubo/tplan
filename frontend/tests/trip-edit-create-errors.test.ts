import { accessOf } from '@/modules/collaboration';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountTripView } from '@/pages/trip-edit/views/tripView';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

// The guided editor's "Create trip and continue": client rules, then the server's 422 `issues`
// mapped onto the same inline fields.

const blank = (): ApiTrip => ({
  id: '', user_id: '', name: '', description: null, start_date: null, end_date: null,
  cover_image_url: null, is_public: false, public_slug: null, destinations: [],
});

function setup(createTrip: ViewCtx['createTrip']) {
  const api = new Proxy({}, { get: () => vi.fn(async () => ({ id: 1 })) }) as unknown as EditorApi;
  const store = new EditorStore(blank(), api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  const ctx: ViewCtx = {
    store, go: vi.fn(),
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew: true,
    createTrip,
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true),
    highlight: vi.fn(),
    access: accessOf(null),
    confirmDeleteTrip: vi.fn(),
  };
  const view = mountTripView(ctx);
  document.body.append(view.el);
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const type = (id: string, value: string): void => {
    const el = $<HTMLInputElement>(id);
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = async (): Promise<void> => {
    $('metadata-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  };
  return { ctx, $, type, submit };
}

beforeEach(() => { document.body.innerHTML = ''; });

class ApiErr extends Error {
  constructor(public status: number, public issues: Array<{ path: string; message: string; code?: string; params?: Record<string, unknown> }> = []) { super('x'); }
}

describe('guided editor: create trip', () => {
  it('a 5-digit year is refused before any request, with a plain message and focus', async () => {
    const createTrip = vi.fn(async () => {});
    const { $, type, submit } = setup(createTrip);
    type('trip-name', 'Japan');
    type('trip-start-date', '20260-10-13');
    await submit();
    expect(createTrip).not.toHaveBeenCalled();
    expect($('trip-start-date').getAttribute('aria-invalid')).toBe('true');
    expect($('trip-start-date-error').textContent).toMatch(/four digits/);
    expect(document.activeElement).toBe($('trip-start-date'));
  });

  it('a 6-digit year in the end date is refused client-side', async () => {
    const createTrip = vi.fn(async () => {});
    const { $, type, submit } = setup(createTrip);
    type('trip-name', 'Japan');
    type('trip-end-date', '202610-01-01');
    await submit();
    expect(createTrip).not.toHaveBeenCalled();
    expect($('trip-end-date').getAttribute('aria-invalid')).toBe('true');
  });

  it('sends the cleaned payload (NUL stripped, trimmed, empty optionals null)', async () => {
    const createTrip = vi.fn(async () => {});
    const { type, submit } = setup(createTrip);
    type('trip-name', '  Ja\u0000pan  ');
    type('trip-cover', ' https://example.com/a\u0000.jpg ');
    await submit();
    expect(createTrip).toHaveBeenCalledWith({
      name: 'Japan', description: null, start_date: null, end_date: null, cover_image_url: 'https://example.com/a.jpg',
    });
  });

  it('a 422 with issues marks the named fields instead of the generic sentence', async () => {
    const createTrip = vi.fn(async () => { throw new ApiErr(422, [{ path: 'end_date', code: 'date_order', message: 'end_date must be on or after start_date' }]); });
    const { $, type, submit } = setup(createTrip);
    type('trip-name', 'Japan');
    await submit();
    expect($('trip-end-date').getAttribute('aria-invalid')).toBe('true');
    expect($('trip-end-date-error').textContent).toBe('The trip cannot end before it starts.');
    expect($('metadata-error').hidden).toBe(true);
    expect(document.activeElement).toBe($('trip-end-date'));
    expect(($('metadata-save-btn') as HTMLButtonElement).disabled).toBe(false);
    expect($<HTMLInputElement>('trip-name').value).toBe('Japan');
  });

  it('a 422 on the cover link opens "More options" and marks the cover field', async () => {
    const createTrip = vi.fn(async () => { throw new ApiErr(422, [{ path: 'cover_image_url', message: 'Invalid url' }]); });
    const { $, type, submit } = setup(createTrip);
    type('trip-name', 'Japan');
    await submit();
    expect($('trip-cover').getAttribute('aria-invalid')).toBe('true');
    expect(($('trip-cover').closest('details') as HTMLDetailsElement).open).toBe(true);
  });

  it('a 422 whose issues map to no field falls back to the short sentence', async () => {
    const createTrip = vi.fn(async () => { throw new ApiErr(422, [{ path: 'is_public', message: 'Expected boolean' }]); });
    const { $, type, submit } = setup(createTrip);
    type('trip-name', 'Japan');
    await submit();
    expect($('metadata-error').hidden).toBe(false);
    expect($('metadata-error').textContent).toBe('Check the name and the dates.');
  });

  it('a 422 without issues (older API) uses the same fallback', async () => {
    const createTrip = vi.fn(async () => { throw new ApiErr(422); });
    const { $, type, submit } = setup(createTrip);
    type('trip-name', 'Japan');
    await submit();
    expect($('metadata-error').textContent).toBe('Check the name and the dates.');
  });

  it('UX-02: a 429 with Retry-After says the real wait and holds the button until then', async () => {
    vi.useFakeTimers();
    try {
      const limited = Object.assign(new ApiErr(429), { retryAfterSec: 30 });
      const a = setup(vi.fn(async () => { throw limited; }));
      a.type('trip-name', 'Japan');
      a.$('metadata-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(a.$('metadata-error').textContent).toBe('Too many requests. Wait 30 seconds and try again.');
      const submit = a.$('metadata-form').querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(submit.disabled).toBe(true);
      expect(submit.textContent).toBe('Try again in 30 s');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(submit.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('429 and network errors keep their own messages', async () => {
    const a = setup(vi.fn(async () => { throw new ApiErr(429); }));
    a.type('trip-name', 'Japan');
    await a.submit();
    expect(a.$('metadata-error').textContent).toMatch(/too quickly/);

    document.body.innerHTML = '';
    const b = setup(vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    b.type('trip-name', 'Japan');
    await b.submit();
    expect(b.$('metadata-error').textContent).toMatch(/Check your connection/);
  });
});
