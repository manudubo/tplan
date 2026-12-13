// FP-01 follow-up (round 3): reading the editor's outbox at opening can fail (no IndexedDB, a read error) or find records
// it cannot read. Before, the person was told nothing; now one notice says it: a toast, or a sentence inside the offline
// banner when that banner is up, never both at once (UX-14).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { mountEditor, type EditorDeps } from '@/pages/trip-edit/app';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { describeBanner, deviceLoadNote } from '@/pages/trip-edit/status';
import type { QueueSnapshot } from '@/pages/trip-edit/saveQueue';
import { createMemoryOutboxPort, createOutbox, keptChangeCount, outboxScope, type OutboxEntry } from '@/pages/trip-edit/outbox';
import { en } from '@/i18n/catalog/en/editor';
import { es } from '@/i18n/catalog/es/editor';
import type { ApiTrip } from '@/types';

const BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'trip-edit.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

const snap = (over: Partial<QueueSnapshot> = {}): QueueSnapshot =>
  ({ status: 'idle', pending: 0, lastSavedAt: null, error: null, issues: [], stored: 0, storage: 'ok', ...over });

const trip = (): ApiTrip => ({
  id: '1', user_id: '1', name: 'Japan', description: null, start_date: '2026-02-22', end_date: '2026-02-26',
  cover_image_url: null, is_public: false, public_slug: null, version: 2, transits: [],
  destinations: [{
    id: '5', trip_id: '1', city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-22', end_date: '2026-02-24', lat: 35, lng: 135,
    zoom_level: 12, order_index: 0, version: 1, days: [],
  }],
} as unknown as ApiTrip);

function deps(port: ReturnType<typeof createMemoryOutboxPort>, api: Record<string, unknown> = {}): EditorDeps {
  const noop = vi.fn(async () => ({}));
  return {
    api: new Proxy(api, { get: (t, k) => (t as Record<string | symbol, unknown>)[k] ?? noop }) as unknown as EditorDeps['api'],
    fetchTrip: vi.fn(async () => trip()),
    makeTrip: vi.fn(async () => trip()),
    createSearch: () => new PlaceSearch({ search: async () => [] }),
    outboxPort: () => port,
    account: () => 'sub-1',
  };
}

const wait = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));
const toasts = (): string[] => Array.from(document.querySelectorAll('#toast-container .toast-msg')).map((n) => n.textContent ?? '');
const setOnline = (on: boolean): void => { Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => on }); };
const corrupt = (id: string): OutboxEntry => ({ v: 9, id, scope: outboxScope('sub-1', '1') } as unknown as OutboxEntry);

beforeEach(() => {
  setOnline(true);
  document.body.innerHTML = BODY;
  window.history.replaceState(null, '', '/tplan/trip-edit.html?tripId=1#route');
});
afterEach(() => { setOnline(true); document.body.innerHTML = ''; });

describe('outbox loadReport', () => {
  it('a storage that cannot be read reports failed, with no entries, and never throws', async () => {
    const port = createMemoryOutboxPort();
    port.failWith = Object.assign(new Error('denied'), { name: 'SecurityError' });
    const r = await createOutbox(port, outboxScope('sub-1', '1')).loadReport();
    expect(r).toEqual({ entries: [], failed: true, unreadable: 0 });
  });

  it('unreadable records are counted, never returned, and deleted so the next opening does not report them again', async () => {
    const port = createMemoryOutboxPort();
    const box = createOutbox(port, outboxScope('sub-1', '1'));
    await box.add('ok1', 'Save Kyoto', { kind: 'dest.patch', ref: 'c#5', fields: { city_name: 'Kioto' }, version: 1 });
    port.rows.set('bad1', corrupt('bad1'));
    port.rows.set('bad2', corrupt('bad2'));
    const r = await box.loadReport();
    expect(r.failed).toBe(false);
    expect(r.unreadable).toBe(2);
    expect(r.entries.map((e) => e.id)).toEqual(['ok1']);
    expect([...port.rows.keys()]).toEqual(['ok1']);
    expect((await box.loadReport()).unreadable).toBe(0);
  });

  it('keptChangeCount counts the kept changes of one account and trip, 0 when the storage fails', async () => {
    const port = createMemoryOutboxPort();
    await createOutbox(port, outboxScope('sub-1', '1')).add('e1', 'Save', { kind: 'trip.patch', fields: { name: 'x' }, version: 1 });
    expect(await keptChangeCount('sub-1', '1', port)).toBe(1);
    expect(await keptChangeCount('sub-2', '1', port)).toBe(0);
    port.failWith = new Error('boom');
    expect(await keptChangeCount('sub-1', '1', port)).toBe(0);
  });
});

describe('the words (status.ts)', () => {
  it('a failed read and unreadable changes each have a sentence, in English and Spanish', () => {
    expect(deviceLoadNote(snap())).toBe('');
    expect(deviceLoadNote(snap({ deviceLoad: { failed: true, unreadable: 0 } }))).toMatch(/could not be read/);
    expect(deviceLoadNote(snap({ deviceLoad: { failed: false, unreadable: 2 } }))).toMatch(/^2 changes kept on this device could not be read and were discarded/);
    for (const k of ['editor.outbox.loadFailed', 'editor.outbox.unreadable', 'editor.outbox.loadOffline'] as const) {
      expect(en[k]).toBeTruthy();
      expect(es[k]).toBeTruthy();
    }
  });

  it('the offline banner carries the sentence: one banner, not a banner and a second notice', () => {
    const b = describeBanner(snap({ status: 'offline', pending: 1, stored: 1, deviceLoad: { failed: false, unreadable: 1 } }))!;
    expect(b.kind).toBe('offline');
    expect(b.detail).toMatch(/saved on this device.*1 change kept on this device could not be read and was discarded/);
    // With nothing to say otherwise there is no banner: the page shows a toast instead.
    expect(describeBanner(snap({ deviceLoad: { failed: true, unreadable: 0 } }))).toBeNull();
  });
});

describe('the editor page', () => {
  it('online, the outbox cannot be read: one toast says so and no banner appears', async () => {
    const port = createMemoryOutboxPort();
    port.failWith = Object.assign(new Error('denied'), { name: 'SecurityError' });
    const app = mountEditor({ trip: trip() }, deps(port));
    await wait();
    expect(toasts()).toEqual([expect.stringMatching(/Changes kept on this device could not be read/)]);
    expect(document.querySelector('#te-banners .te-banner')).toBeNull();
    app.dispose();
  });

  it('online, unreadable kept changes: one toast with the count, the readable ones still go out', async () => {
    const port = createMemoryOutboxPort();
    await createOutbox(port, outboxScope('sub-1', '1')).add('e1', 'Save Kyoto', { kind: 'dest.patch', ref: 'c#5', fields: { city_name: 'Kioto' }, version: 1 });
    port.rows.set('bad1', corrupt('bad1'));
    const updateDestination = vi.fn(async () => ({ version: 2 }));
    const app = mountEditor({ trip: trip() }, deps(port, { updateDestination }));
    await vi.waitFor(() => expect(updateDestination).toHaveBeenCalled());
    expect(toasts()).toEqual(['1 change kept on this device could not be read and was discarded. Check that the trip shows what you expect.']);
    app.dispose();
  });

  it('offline with the offline banner up: the banner says it, and no toast stacks on it', async () => {
    setOnline(false);
    const port = createMemoryOutboxPort();
    await createOutbox(port, outboxScope('sub-1', '1')).add('e1', 'Save Kyoto', { kind: 'dest.patch', ref: 'c#5', fields: { city_name: 'Kioto' }, version: 1 });
    port.rows.set('bad1', corrupt('bad1'));
    const app = mountEditor({ trip: trip() }, deps(port));
    await vi.waitFor(() => expect(document.querySelector('#te-banners .te-banner--offline')).not.toBeNull());
    expect(document.querySelector('#te-banners .te-banner--offline')!.textContent).toContain('could not be read and was discarded');
    expect(toasts()).toEqual([]);
    app.dispose();
  });

  it('an outbox that reads fine says nothing extra', async () => {
    const app = mountEditor({ trip: trip() }, deps(createMemoryOutboxPort()));
    await wait();
    expect(toasts()).toEqual([]);
    app.dispose();
  });
});
