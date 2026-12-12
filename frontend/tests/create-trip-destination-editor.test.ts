// Audit 2026-12-12 REF-03 and UX-03: the editor end of "create a trip by where you are going". With the optimistic create, the
// dashboard hands over the typed values and the chosen place; the editor creates the trip (POST /trips), puts its id in the
// address, adds the place as the first stop (POST /trips/:id/destinations) and opens on that city, not on a route of one stop.
// Real trip-edit.ts, mocked keycloak-js, API client and editor screen.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { stashPendingTrip } from '@/modules/pendingTrip';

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

const sections = vi.hoisted(() => ({ mountEditor: vi.fn(() => ({ dispose: vi.fn(), settleForLeave: vi.fn() })) }));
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

async function openPending(): Promise<void> {
  window.history.replaceState(null, '', '/PruebaMapJapan/trip-edit.html?pending=1');
  stashPendingTrip(pending);
  h.nextInit.push(() => Promise.resolve(true));
  vi.resetModules();
  const mod = await import('@/pages/trip-edit');
  mod.initTripEdit(() => undefined);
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

  it('a stop that fails to save: the trip opens on its route and the message names the city; no second trip', async () => {
    api.createDestination.mockRejectedValue(new TypeError('Failed to fetch'));
    await openPending();
    await vi.waitFor(() => expect(sections.mountEditor).toHaveBeenCalledTimes(1));
    expect(api.createTrip).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?tripId=9');
    expect(window.location.hash).toBe('');
    expect(document.body.textContent).toContain('Your trip is ready, but Kyoto was not added. Add it again under Add a destination.');
  });
});
