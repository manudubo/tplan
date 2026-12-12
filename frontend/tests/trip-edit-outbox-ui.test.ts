// FP-01 / UX-12 (audit 2026-12-12): what the person sees of the editor's outbox. Offline with every change on the device the
// banner says so (and closing the tab is no longer a loss); storage that refuses says the changes live only in the tab;
// a reopened trip shows and sends the changes a closed tab left; a stale replay is a conflict with Reload.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { mountEditor, type EditorDeps } from '@/pages/trip-edit/app';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { describeBanner, describeStatus } from '@/pages/trip-edit/status';
import type { QueueSnapshot } from '@/pages/trip-edit/saveQueue';
import { createMemoryOutboxPort, createOutbox, outboxScope } from '@/pages/trip-edit/outbox';
import type { ApiTrip } from '@/types';

const BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'trip-edit.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

const snap = (over: Partial<QueueSnapshot> = {}): QueueSnapshot =>
  ({ status: 'idle', pending: 0, lastSavedAt: null, error: null, issues: [], stored: 0, storage: 'ok', ...over });

describe('the words of the outbox (status.ts)', () => {
  it('offline with every waiting change on the device: "saved on this device", with the count, and no "don\'t close the tab"', () => {
    const s = snap({ status: 'offline', pending: 3, stored: 3 });
    expect(describeStatus(s).text).toBe('Offline · saved on this device');
    const b = describeBanner(s)!;
    expect(b.detail).toBe('3 changes are saved on this device and go out by themselves when you are back online, even if you close the tab.');
    expect(b.detail).not.toMatch(/close the tab yet/);
  });

  it('a change that is only in the tab keeps the older honest words', () => {
    const s = snap({ status: 'offline', pending: 2, stored: 1 });
    expect(describeStatus(s).text).toMatch(/^Offline · will save/);
    expect(describeBanner(s)!.detail).toMatch(/Don’t close the tab yet/);
  });

  it('a storage that refused (private mode, full) says why and to keep the tab open', () => {
    expect(describeBanner(snap({ status: 'offline', pending: 1, storage: 'unavailable' }))!.detail).toMatch(/private mode.*Keep the tab open/);
    expect(describeBanner(snap({ status: 'offline', pending: 1, storage: 'full' }))!.detail).toMatch(/no room left/);
  });

  it('a failure being retried says how many changes wait', () => {
    const b = describeBanner(snap({ status: 'error', pending: 4, stored: 4, error: { kind: 'transient', message: 'Can\'t reach the server.', willRetry: true } }))!;
    expect(b).toMatchObject({ kind: 'error', retry: true });
    expect(b.detail).toContain('4 changes waiting.');
  });

  it('a conflict has its own title and Reload', () => {
    const b = describeBanner(snap({ issues: [{ label: 'Save Kyoto', message: 'x', conflict: true }] }))!;
    expect(b).toMatchObject({ kind: 'issues', conflict: true, reload: true, title: 'Someone else changed this in the meantime' });
  });
});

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

beforeEach(() => {
  document.body.innerHTML = BODY;
  window.history.replaceState(null, '', '/PruebaMapJapan/trip-edit.html?tripId=1#route');
});
afterEach(() => { document.body.innerHTML = ''; });

describe('the editor page with an outbox', () => {
  it('a trip reopened after a closed tab shows the kept rename, sends it with its If-Match and says so', async () => {
    const port = createMemoryOutboxPort();
    await createOutbox(port, outboxScope('sub-1', '1')).add('e1', 'Save Kyoto', { kind: 'dest.patch', ref: 'c#5', fields: { city_name: 'Kioto' }, version: 1 });
    let release!: () => void;
    const updateDestination = vi.fn(() => new Promise((r) => { release = () => r({ version: 2 }); }));
    const app = mountEditor({ trip: trip() }, deps(port, { updateDestination }));
    await vi.waitFor(() => expect(updateDestination).toHaveBeenCalled());
    expect(app.store.trip.destinations[0]!.city_name).toBe('Kioto');
    expect(updateDestination.mock.calls[0]).toEqual(['1', '5', { city_name: 'Kioto' }, 1]);
    expect(document.getElementById('te-recovered-banner')!.textContent).toBe('Recovered 1 change made on this device before the page closed. Sending it now.');
    release();
    await vi.waitFor(() => expect(document.getElementById('te-recovered-banner')!.textContent).toBe(''));
    expect(port.rows.size).toBe(0);
    app.dispose();
  });

  it('offline: an edit is kept on the device, the banner says so and leaving the page asks nothing', async () => {
    const port = createMemoryOutboxPort();
    const app = mountEditor({ trip: trip() }, deps(port));
    await wait();
    window.dispatchEvent(new Event('offline'));
    app.store.patchTrip({ name: 'Japan 2027' }, true);
    await wait();
    expect(port.rows.size).toBe(1);
    expect(document.querySelector('#te-banners .te-banner--offline')!.textContent).toContain('saved on this device');
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(false);
    app.dispose();
  });

  it('storage refused (private mode): the editor still works, the banner says to keep the tab open and leaving asks first', async () => {
    const port = createMemoryOutboxPort();
    port.failWith = Object.assign(new Error('denied'), { name: 'SecurityError' });
    const app = mountEditor({ trip: trip() }, deps(port));
    await wait();
    window.dispatchEvent(new Event('offline'));
    app.store.patchTrip({ name: 'Japan 2027' }, true);
    await wait();
    expect(app.store.trip.name).toBe('Japan 2027');
    expect(document.querySelector('#te-banners .te-banner--offline')!.textContent).toMatch(/private mode/);
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    app.dispose();
  });

  it('a kept change that somebody else\'s save made stale is shown as a conflict with Reload', async () => {
    const port = createMemoryOutboxPort();
    await createOutbox(port, outboxScope('sub-1', '1')).add('e1', 'Save Kyoto', { kind: 'dest.patch', ref: 'c#5', fields: { city_name: 'Kioto' }, version: 0 });
    const updateDestination = vi.fn(async () => { throw Object.assign(new Error('stale'), { status: 409, code: 'stale_trip' }); });
    const app = mountEditor({ trip: trip() }, deps(port, { updateDestination }));
    await vi.waitFor(() => expect(document.querySelector('#te-banners [data-conflict="true"]')).not.toBeNull());
    expect(document.querySelector('#te-banners')!.textContent).toContain('Someone else changed this in the meantime');
    expect(document.getElementById('save-reload')).not.toBeNull();
    app.dispose();
  });
});
