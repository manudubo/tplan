// Audit 2026-12-12 REF-03 and UX-03: the editor end of "create a trip by where you are going". With the optimistic create, the
// dashboard hands over the typed values and the chosen place; the editor creates the trip (POST /trips), puts its id in the
// address, adds the place as the first stop (POST /trips/:id/destinations) and opens on that city, not on a route of one stop.
// Real trip-edit.ts, mocked keycloak-js, API client and editor screen.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { stashPendingTrip, stashFailedFirstStop } from '@/modules/pendingTrip';

const h = vi.hoisted(() => ({ nextInit: [] as Array<() => Promise<boolean>> }));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    token: string | undefined;
    tokenParsed: Record<string, unknown> | undefined;
    didInitialize = false;
    init = vi.fn(() => {
      this.didInitialize = true;
      const impl = h.nextInit.shift() ?? (() => new Promise<boolean>(() => {}));
      return impl().then((auth) => {
        this.authenticated = auth;
        this.token = auth ? 'tok' : undefined;
        this.tokenParsed = auth ? { sub: 'user-1', name: 'Test User' } : undefined;
        return auth;
      });
    });
    login = vi.fn(async () => {});
    isTokenExpired = vi.fn(() => false);
    updateToken = vi.fn(async () => true);
  },
}));

vi.mock('@/components/Navbar', () => ({}));

const sections = vi.hoisted(() => {
  // The editor as trip-edit.ts sees it: after a retry it takes the server's copy (replaceTrip) and opens the city (go).
  const app = {
    dispose: vi.fn(),
    settleForLeave: vi.fn(async () => true),
    go: vi.fn(),
    store: { trip: { destinations: [] as Array<{ id: string; _key: string }> }, replaceTrip: vi.fn() },
  };
  app.store.replaceTrip.mockImplementation((t: { destinations: Array<{ id: number }> }) => {
    app.store.trip = { destinations: t.destinations.map((d) => ({ id: String(d.id), _key: `c${d.id}` })) };
  });
  return { app, mountEditor: vi.fn(() => app) };
});
vi.mock('@/pages/trip-edit/app', () => ({ mountEditor: sections.mountEditor }));

const api = vi.hoisted(() => ({
  getTrip: vi.fn(),
  createTrip: vi.fn(),
  createDestination: vi.fn(),
  apiUrl: (p: string) => `http://localhost:8787/api${p}`,
}));
vi.mock('@/api/client', () => api);

const BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'trip-edit.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

const pending = {
  name: 'Kyoto, March 2027', description: null, start_date: '2027-03-04', end_date: '2027-03-08',
  destination: { city_name: 'Kyoto', country: 'Japan', lat: 35.0116, lng: 135.7681 },
};
const made = { id: 9, name: 'Kyoto, March 2027', start_date: '2027-03-04', end_date: '2027-03-08', destinations: [] };
const stop = { id: 31, trip_id: 9, city_name: 'Kyoto', country: 'Japan', days: [] };

async function openPending(navigate: (url: string) => void = () => undefined): Promise<void> {
  window.history.replaceState(null, '', '/PruebaMapJapan/trip-edit.html?pending=1');
  stashPendingTrip(pending);
  h.nextInit.push(() => Promise.resolve(true));
  vi.resetModules();
  const mod = await import('@/pages/trip-edit');
  mod.initTripEdit(navigate);
}

beforeEach(() => {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  h.nextInit.length = 0;
  window.sessionStorage.clear();
  api.createTrip.mockReset().mockResolvedValue(made);
  api.createDestination.mockReset().mockResolvedValue(stop);
  sections.mountEditor.mockClear();
  document.body.innerHTML = BODY;
  document.body.className = '';
});

afterEach(() => { vi.restoreAllMocks(); });

describe('the editor adds the place chosen in the create dialog', () => {
  it('creates the trip, then the stop over the trip dates, and opens the editor on that city', async () => {
    await openPending();
    await vi.waitFor(() => expect(sections.mountEditor).toHaveBeenCalledTimes(1));
    expect(api.createTrip).toHaveBeenCalledTimes(1);
    expect(api.createDestination).toHaveBeenCalledWith('9', {
      city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-04', end_date: '2027-03-08', lat: 35.0116, lng: 135.7681, zoom_level: 12, order_index: 0,
    }, { idempotencyKey: expect.any(String) });
    expect(api.createTrip.mock.invocationCallOrder[0]!).toBeLessThan(api.createDestination.mock.invocationCallOrder[0]!);
    expect(window.location.search).toBe('?tripId=9');
    expect(window.location.hash).toBe('#city/31');
    expect(sections.mountEditor).toHaveBeenCalledWith({ trip: { ...made, destinations: [stop] } });
  });

  // UX-03 changed this case on purpose: it pinned a toast with no reason and no way to try again ("Add it again under Add a
  // destination."); the stop's failure is now a banner that says why and offers the same request again (next block).
  it('a stop that fails to save: the trip opens on its route and the banner names the city; no second trip', async () => {
    api.createDestination.mockRejectedValue(new TypeError('Failed to fetch'));
    await openPending();
    await vi.waitFor(() => expect(sections.mountEditor).toHaveBeenCalledTimes(1));
    expect(api.createTrip).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?tripId=9');
    expect(window.location.hash).toBe('');
    expect(document.getElementById('te-first-stop')?.textContent).toContain('Your trip is ready, but Kyoto was not added.');
  });
});

const banner = (): HTMLElement => document.getElementById('te-first-stop')!;
const retryBtn = (): HTMLButtonElement | null => document.querySelector<HTMLButtonElement>('#first-stop-retry');
const apiError = (status: number, code: string, extra: Record<string, unknown> = {}): Error => Object.assign(new Error(code), { status, code, ...extra });

describe('UX-03: the stop that was not added says why and can be added again', () => {
  beforeEach(() => {
    sections.app.go.mockClear();
    sections.app.settleForLeave.mockClear();
    sections.app.store.replaceTrip.mockClear();
    api.getTrip.mockReset().mockResolvedValue({ ...made, destinations: [stop] });
  });

  it('the place search service is down: says so (not "check your connection"), above the save banners, and Add Kyoto works', async () => {
    api.createDestination.mockRejectedValueOnce(apiError(503, 'upstream_unavailable')).mockResolvedValueOnce(stop);
    await openPending();
    await vi.waitFor(() => expect(banner()).not.toBeNull());
    expect(banner().nextElementSibling?.id).toBe('te-banners');
    expect(banner().querySelector('[role="alert"]')).not.toBeNull();
    expect(banner().textContent).toContain("The outside service we ask for this isn't answering right now.");
    expect(banner().textContent).toContain('You can also add the stop under Add a destination.');
    expect(retryBtn()?.textContent).toBe('Add Kyoto');
    const firstKey = (api.createDestination.mock.calls[0]![2] as { idempotencyKey: string }).idempotencyKey;
    retryBtn()!.click();
    await vi.waitFor(() => expect(sections.app.go).toHaveBeenCalledWith({ step: 'city', destKey: 'c31', date: null }));
    // The same request, with the same key: a stop the server did make is answered again, never made twice.
    expect(api.createDestination).toHaveBeenCalledTimes(2);
    expect(api.createDestination.mock.calls[1]).toEqual(api.createDestination.mock.calls[0]);
    expect((api.createDestination.mock.calls[1]![2] as { idempotencyKey: string }).idempotencyKey).toBe(firstKey);
    expect(sections.app.store.replaceTrip).toHaveBeenCalledWith({ ...made, destinations: [stop] });
    expect(document.getElementById('te-first-stop')).toBeNull();
    expect(api.createTrip).toHaveBeenCalledTimes(1);
  });

  it('too many requests: the button waits for the server\'s Retry-After, counting down', async () => {
    api.createDestination.mockRejectedValue(apiError(429, 'rate_limited', { retryAfterSec: 20 }));
    await openPending();
    await vi.waitFor(() => expect(banner()).not.toBeNull());
    expect(banner().textContent).toContain('20 seconds');
    expect(retryBtn()?.disabled).toBe(true);
    expect(retryBtn()?.textContent).toMatch(/20/);
  });

  it('a retry that fails again says the new reason and keeps the banner', async () => {
    api.createDestination.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(apiError(500, 'internal_error'));
    await openPending();
    await vi.waitFor(() => expect(retryBtn()).not.toBeNull());
    retryBtn()!.click();
    await vi.waitFor(() => expect(banner().textContent).toContain('The server had a problem.'));
    expect(document.activeElement).toBe(retryBtn());
    expect(sections.app.go).not.toHaveBeenCalled();
  });

  it('a full trip (422 trip_quota_exceeded): its own sentence and no Try again, which cannot help', async () => {
    api.createDestination.mockRejectedValue(apiError(422, 'trip_quota_exceeded', { quota: { resource: 'destinations', maximum: 60 } }));
    await openPending();
    await vi.waitFor(() => expect(banner()).not.toBeNull());
    expect(banner().textContent).toContain('This trip already has the most stops it can hold (60).');
    expect(retryBtn()).toBeNull();
    (document.getElementById('first-stop-dismiss') as HTMLButtonElement).click();
    expect(document.getElementById('te-first-stop')).toBeNull();
  });

  it('with unsaved work in the editor, the added stop is opened by loading its address, not by swapping the trip under it', async () => {
    api.createDestination.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(stop);
    sections.app.settleForLeave.mockResolvedValueOnce(false);
    const navigate = vi.fn();
    await openPending(navigate);
    await vi.waitFor(() => expect(retryBtn()).not.toBeNull());
    retryBtn()!.click();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('trip-edit.html?tripId=9#city/31'));
    expect(sections.app.store.replaceTrip).not.toHaveBeenCalled();
  });
});

describe('UX-03: the dashboard handed over a stop it could not add', () => {
  async function openTrip(trip: unknown): Promise<void> {
    api.getTrip.mockReset().mockResolvedValue(trip);
    window.history.replaceState(null, '', '/PruebaMapJapan/trip-edit.html?tripId=9');
    h.nextInit.push(() => Promise.resolve(true));
    vi.resetModules();
    const mod = await import('@/pages/trip-edit');
    mod.initTripEdit(() => undefined);
    await vi.waitFor(() => expect(sections.mountEditor).toHaveBeenCalledTimes(1));
  }
  const body = { city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-04', end_date: '2027-03-08', lat: 35.0116, lng: 135.7681, zoom_level: 12, order_index: 0 };
  const handOver = (): void => stashFailedFirstStop({ tripId: '9', body, key: 'key-12345678', error: { status: null, code: null, retryAfterSec: null, quota: null, unreached: true } });

  it('the editor shows the banner, with the reason, and retries with the dashboard\'s key', async () => {
    handOver();
    await openTrip(made);
    expect(banner().textContent).toContain('Your trip is ready, but Kyoto was not added.');
    expect(banner().textContent).toContain("Couldn't reach the server.");
    api.createDestination.mockResolvedValueOnce(stop);
    api.getTrip.mockResolvedValue({ ...made, destinations: [stop] });
    retryBtn()!.click();
    await vi.waitFor(() => expect(api.createDestination).toHaveBeenCalledWith('9', body, { idempotencyKey: 'key-12345678' }));
  });

  it('nothing when the server holds the stop after all (the answer was lost, not the request)', async () => {
    handOver();
    await openTrip({ ...made, destinations: [{ ...stop, lat: '35.0116', lng: '135.7681' }] });
    expect(document.getElementById('te-first-stop')).toBeNull();
  });

  it('nothing for another trip', async () => {
    stashFailedFirstStop({ tripId: '8', body, key: 'key-12345678', error: { status: 503, code: null, retryAfterSec: null, quota: null, unreached: false } });
    await openTrip(made);
    expect(document.getElementById('te-first-stop')).toBeNull();
  });
});
