// Dashboard first paint (new-user walkthrough, finding 1): the last known list of THIS owner paints at once and the server
// answer refreshes it; a normal load never shows "taking longer"; another owner's copy is never shown.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ sub: 'u1' as string | null }));
vi.mock('@/auth/keycloak', () => ({
  keycloak: { login: vi.fn() },
  loginRedirectUri: vi.fn(() => 'https://app.test/dashboard.html'),
  hasSessionHint: vi.fn(() => false),
  initKeycloak: vi.fn(() => new Promise(() => {})),
  retryAuth: vi.fn(),
  getAuthStatus: vi.fn().mockReturnValue('pending'),
  getAuthUnavailableReason: vi.fn().mockReturnValue(null),
  onAuthStatusChange: vi.fn().mockReturnValue(() => {}),
  getUserInfo: vi.fn(() => (h.sub ? { id: h.sub, name: 'T' } : null)),
  getToken: vi.fn(),
  login: vi.fn(),
}));
vi.mock('@/components/Navbar', () => ({}));
vi.mock('@/components/SearchBar', () => ({}));
vi.mock('@/modules/passkeyCampaign', () => ({ checkPasskeyCampaign: vi.fn(), createPrefsStore: vi.fn(), runNewUserOnboarding: vi.fn() }));
const api = vi.hoisted(() => ({
  getMe: vi.fn(), getMyTrips: vi.fn(), createTrip: vi.fn(), updateMe: vi.fn(),
  EMAIL_NOT_VERIFIED_EVENT: 'travelmap:email-not-verified',
  ApiError: class ApiError extends Error {},
  apiUrl: (p: string) => `http://localhost/api${p}`,
}));
vi.mock('@/api/client', () => api);

const store = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));
vi.mock('@/modules/tripCache', async () => {
  const real = await vi.importActual<typeof import('@/modules/tripCache')>('@/modules/tripCache');
  const cache = real.createTripCache({
    async getAll() { return [...store.rows.values()] as never; },
    async put(r) { store.rows.set(r.key, r); },
    async remove(keys) { keys.forEach((k) => store.rows.delete(k)); },
    async clear() { store.rows.clear(); },
  });
  return { ...real, tripCache: () => cache, clearTripCache: () => { store.rows.clear(); } };
});

import { loadTrips, SLOW_TRIPS_MS } from '@/pages/dashboard';
import { tripCache } from '@/modules/tripCache';
import type { ApiTrip } from '@/types';

const trip = (id: string, name = `Trip ${id}`): ApiTrip => ({
  id, user_id: 'u', name, description: null, start_date: null, end_date: null,
  cover_image_url: null, is_public: false, public_slug: null, destinations: [],
});
const grid = (): HTMLElement => document.getElementById('trips-grid')!;
const titles = (): string[] => [...grid().querySelectorAll('.trip-card-title')].map((n) => n.textContent ?? '');
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

beforeEach(() => {
  vi.useFakeTimers();
  h.sub = 'u1';
  store.rows.clear();
  document.body.innerHTML = '<p id="trips-status" role="status"></p><div id="trips-grid" hidden></div><div id="create-trip-overlay" hidden></div>';
  api.getMyTrips.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('dashboard with a last known list', () => {
  it('paints the copy before the server answers, then refreshes it, with no slow notice', async () => {
    await tripCache().saveList('u1', [trip('1', 'Old name')]);
    const d = deferred<ApiTrip[]>();
    api.getMyTrips.mockReturnValue(d.promise);
    const p = loadTrips();
    await vi.advanceTimersByTimeAsync(0);
    expect(titles()).toEqual(['Old name']);
    await vi.advanceTimersByTimeAsync(SLOW_TRIPS_MS + 1000);
    expect(grid().querySelector('#trips-slow')).toBeNull();
    expect(titles()).toEqual(['Old name']);
    d.resolve([trip('1', 'New name'), trip('2', 'Second')]);
    await p;
    expect(titles()).toEqual(['New name', 'Second']);
    await vi.advanceTimersByTimeAsync(0);
    expect((await tripCache().loadList('u1'))?.trips).toHaveLength(2);
  });

  it('never paints another owner\'s copy (user switch): skeleton until the server answers', async () => {
    await tripCache().saveList('u1', [trip('1', 'Previous person')]);
    h.sub = 'u2';
    const d = deferred<ApiTrip[]>();
    api.getMyTrips.mockReturnValue(d.promise);
    const p = loadTrips();
    await vi.advanceTimersByTimeAsync(0);
    expect(titles()).toEqual([]);
    expect(grid().querySelector('.trip-card--skeleton')).not.toBeNull();
    d.resolve([trip('9', 'Mine')]);
    await p;
    expect(titles()).toEqual(['Mine']);
    await vi.advanceTimersByTimeAsync(0);
    expect(await tripCache().loadList('u1')).toBeNull();
  });

  it('after sign-out wipes the cache nothing is painted', async () => {
    await tripCache().saveList('u1', [trip('1', 'Gone')]);
    await tripCache().clear();
    const d = deferred<ApiTrip[]>();
    api.getMyTrips.mockReturnValue(d.promise);
    void loadTrips();
    await vi.advanceTimersByTimeAsync(0);
    expect(titles()).toEqual([]);
  });

  it('a failed refresh keeps the cards on screen instead of an error card', async () => {
    await tripCache().saveList('u1', [trip('1', 'Kept')]);
    const d = deferred<ApiTrip[]>();
    api.getMyTrips.mockReturnValue(d.promise);
    const p = loadTrips();
    await vi.advanceTimersByTimeAsync(0);
    d.reject(new TypeError('Failed to fetch'));
    await p;
    expect(titles()).toEqual(['Kept']);
    expect(grid().querySelector('#trips-error')).toBeNull();
  });

  it('an empty server answer replaces a stale copy with the empty state', async () => {
    await tripCache().saveList('u1', [trip('1', 'Deleted elsewhere')]);
    const d = deferred<ApiTrip[]>();
    api.getMyTrips.mockReturnValue(d.promise);
    const p = loadTrips();
    await vi.advanceTimersByTimeAsync(0);
    d.resolve([]);
    await p;
    expect(titles()).toEqual([]);
  });
});

// B-02 / UX-07 (round 4, docs/design/ux-ronda-4/heuristica-wcag22.md): the copy paints as soon as the session is known,
// before the profile request, and loadTrips() takes over those cards without a skeleton in between.
describe('dashboard: the last known list before the profile answers (UX-07)', () => {
  it('paintLastKnownTrips shows the copy; loadTrips keeps it on screen and then refreshes it', async () => {
    const { paintLastKnownTrips } = await import('@/pages/dashboard');
    await tripCache().saveList('u1', [trip('1', 'Old name')]);
    paintLastKnownTrips();
    await vi.advanceTimersByTimeAsync(0);
    expect(titles()).toEqual(['Old name']);

    const d = deferred<ApiTrip[]>();
    api.getMyTrips.mockReturnValue(d.promise);
    const p = loadTrips();
    expect(titles()).toEqual(['Old name']); // no skeleton over the cards
    expect(grid().querySelector('.trip-card--skeleton')).toBeNull();
    await vi.advanceTimersByTimeAsync(SLOW_TRIPS_MS + 1000);
    expect(grid().querySelector('#trips-slow')).toBeNull();
    d.resolve([trip('1', 'New name')]);
    await p;
    expect(titles()).toEqual(['New name']);
  });

  it('the dashboard asks for the copy before it waits for the profile, and only for an account seen verified here', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '../src/pages/dashboard.ts'), 'utf8');
    const body = src.slice(src.indexOf('async function loadAuthenticated'));
    const paint = body.indexOf('paintLastKnownTrips();');
    expect(paint).toBeGreaterThan(body.indexOf('if (info && hasVerifiedHint(info.id)) {'));
    expect(paint).toBeLessThan(body.indexOf('user = await getMe();'));
  });
});
