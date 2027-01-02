// The "checking your session" notice on the dashboard (docs/design/SESSION-MANAGEMENT.md section 8):
// shown only for a check slower than AUTH_PENDING_DELAY_MS, and the session hint is a rendering
// hint only. Real dashboard.ts + auth modules, mocked keycloak-js and API client.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { AUTH_PENDING_DELAY_MS } from '@/auth/authStatusUI';
import { AUTH_INIT_TIMEOUT_MS, RECOVERY_ATTEMPT_KEY, SESSION_HINT_KEY, SESSION_HINT_TTL_MS } from '@/auth/keycloak';

const h = vi.hoisted(() => ({
  nextInit: [] as Array<() => Promise<boolean>>,
}));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    token: string | undefined;
    tokenParsed: Record<string, unknown> | undefined;
    init = vi.fn(() => {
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
vi.mock('@/components/SearchBar', () => ({}));
vi.mock('@/modules/passkeyCampaign', () => ({
  checkPasskeyCampaign: vi.fn(),
  createPrefsStore: vi.fn(),
  runNewUserOnboarding: vi.fn(),
}));

const api = vi.hoisted(() => ({
  getMe: vi.fn(),
  getMyTrips: vi.fn(),
  createTrip: vi.fn(),
  updateMe: vi.fn(),
  EMAIL_NOT_VERIFIED_EVENT: 'travelmap:email-not-verified',
  ApiError: class ApiError extends Error {
    constructor(public status: number, public code: string) { super(code); }
  },
  apiUrl: (p: string) => `http://localhost:8787/api${p}`,
}));
vi.mock('@/api/client', () => api);

const DASHBOARD_BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'dashboard.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

let SLOW_TRIPS_MS = 0;
/**
 * The dashboard of the running test. Each test loads a fresh copy (vi.resetModules), and a copy keeps working after its
 * test: its keycloak-js and lazy imports resolve in real time, not on the fake clock. Without a stop, a copy that signed
 * in during an earlier test could still paint its empty trip list ("Plan your first trip") into this test's DOM, which is
 * the same document. afterEach stops it, so one test never sees another's page.
 */
let page: typeof import('@/pages/dashboard') | null = null;
async function loadDashboard(): Promise<void> {
  vi.resetModules();
  page = await import('@/pages/dashboard');
  SLOW_TRIPS_MS = page.SLOW_TRIPS_MS;
}

const visible = (id: string): boolean => {
  const node = document.getElementById(id);
  return !!node && !node.closest('[hidden]');
};
const pending = (): boolean => document.getElementById('auth-pending') !== null;
const placeholders = (): number => document.querySelectorAll('#trips-grid .trip-card--skeleton').length;

/**
 * A check that stays open until the test answers it. keycloak-js is fetched on first use, so the check
 * opens (init() is called) a little after the page loads: `ready()` waits for that, and an answer is
 * only meaningful once the check is open.
 */
function slowCheck(): { answer: (v: boolean) => void; ready: () => Promise<void> } {
  const control = {
    open: false,
    answer: (_v: boolean): void => {},
    ready: (): Promise<void> => vi.waitFor(() => expect(control.open).toBe(true)),
  };
  h.nextInit.push(() => new Promise<boolean>((r) => { control.open = true; control.answer = r; }));
  return control;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  window.localStorage.clear();
  window.sessionStorage.clear();
  h.nextInit.length = 0;
  api.getMe.mockReset().mockResolvedValue({ id: 1, name: 'Test User', email: 't@e.st' });
  api.getMyTrips.mockReset().mockResolvedValue([]);
  document.body.innerHTML = DASHBOARD_BODY;
});

afterEach(() => {
  page?.teardownDashboard();
  page = null;
  vi.useRealTimers();
});

describe('the "checking sign-in" notice', () => {
  it('a fast check never shows it', async () => {
    h.nextInit.push(() => new Promise<boolean>((r) => setTimeout(() => r(true), AUTH_PENDING_DELAY_MS - 100)));
    await loadDashboard();
    await vi.advanceTimersByTimeAsync(AUTH_PENDING_DELAY_MS - 100);
    expect(pending()).toBe(false);
    await vi.advanceTimersByTimeAsync(AUTH_INIT_TIMEOUT_MS);
    expect(pending()).toBe(false);
    expect(api.getMyTrips).toHaveBeenCalledTimes(1);
  });

  it('a slow check shows it exactly at the threshold and the answer removes it', async () => {
    const check = slowCheck();
    await loadDashboard();
    await vi.advanceTimersByTimeAsync(AUTH_PENDING_DELAY_MS - 1);
    expect(pending()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(pending()).toBe(true);
    expect(document.querySelectorAll('#auth-pending')).toHaveLength(1);

    check.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(pending()).toBe(false);
    expect(api.getMyTrips).toHaveBeenCalledTimes(1);
  });

  it('a signed-out answer after the threshold removes it and shows the sign-in prompt', async () => {
    const check = slowCheck();
    await loadDashboard();
    await vi.advanceTimersByTimeAsync(AUTH_PENDING_DELAY_MS + 500);
    expect(pending()).toBe(true);
    check.answer(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(pending()).toBe(false);
    expect(visible('dashboard-login-prompt')).toBe(true);
  });

  it('the unavailable state replaces it', async () => {
    slowCheck();
    await loadDashboard();
    await vi.advanceTimersByTimeAsync(AUTH_INIT_TIMEOUT_MS);
    expect(pending()).toBe(false);
    expect(visible('auth-unavailable')).toBe(true);
  });

  it('the threshold is short enough to matter and shorter than the failure timeout', () => {
    expect(AUTH_PENDING_DELAY_MS).toBeGreaterThanOrEqual(600);
    expect(AUTH_PENDING_DELAY_MS).toBeLessThanOrEqual(800);
    expect(AUTH_PENDING_DELAY_MS).toBeLessThan(AUTH_INIT_TIMEOUT_MS);
  });
});

describe('"taking longer than usual" also covers the wait for the session (WP-01, D-11)', () => {
  it('a normal cold check (3.7 s) keeps the placeholders and never shows "taking longer than usual"', async () => {
    slowCheck();
    await loadDashboard();
    await vi.advanceTimersByTimeAsync(3700);
    expect(document.getElementById('trips-slow')).toBeNull();
    expect(document.getElementById('trips-status')?.textContent).not.toContain('taking longer');
    expect(placeholders()).toBeGreaterThan(0);
    expect(SLOW_TRIPS_MS).toBeGreaterThan(AUTH_INIT_TIMEOUT_MS); // the session wait has its own unavailable state at 4 s
    expect(api.getMyTrips).not.toHaveBeenCalled();
  });

  it('the answer ("signed in") after a normal wait replaces the placeholders with the trips, no notice in between', async () => {
    const check = slowCheck();
    await loadDashboard();
    await vi.advanceTimersByTimeAsync(3500);
    expect(document.getElementById('trips-slow')).toBeNull();
    await check.ready();
    check.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(api.getMyTrips).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('trips-slow')).toBeNull();
    expect(placeholders()).toBe(0);
  });
});

describe('the session hint is not what draws the placeholders (WP-01: dashboard.html carries them statically)', () => {
  it('with a recent hint the trip-card placeholders show at once, with no account data or API call', async () => {
    window.localStorage.setItem(SESSION_HINT_KEY, String(Date.now()));
    slowCheck();
    await loadDashboard();
    expect(visible('trips-grid')).toBe(true);
    expect(placeholders()).toBeGreaterThan(0);
    expect(api.getMe).not.toHaveBeenCalled();
    expect(api.getMyTrips).not.toHaveBeenCalled();
    expect(visible('new-trip-btn')).toBe(false);
    expect(document.getElementById('dashboard-greeting')?.textContent).toBe('My Trips');
  });

  it('without a hint the same placeholders show at once (the page is never a blank card), with no account data or API call', async () => {
    slowCheck();
    await loadDashboard();
    expect(visible('trips-grid')).toBe(true);
    expect(placeholders()).toBeGreaterThan(0);
    expect(api.getMe).not.toHaveBeenCalled();
    expect(api.getMyTrips).not.toHaveBeenCalled();
    expect(visible('new-trip-btn')).toBe(false);
    expect(document.getElementById('dashboard-greeting')?.textContent).toBe('My Trips');
  });

  it('a stale hint (older than the SSO lifetime) changes nothing about them', async () => {
    window.localStorage.setItem(SESSION_HINT_KEY, String(Date.now() - SESSION_HINT_TTL_MS - 60_000));
    slowCheck();
    await loadDashboard();
    expect(placeholders()).toBeGreaterThan(0);
  });

  it('signed out and no hint: the placeholders go and the sign-in prompt shows, with no "taking longer" notice later', async () => {
    window.sessionStorage.setItem(RECOVERY_ATTEMPT_KEY, String(Date.now()));
    const check = slowCheck();
    await loadDashboard();
    await check.ready();
    check.answer(false);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(placeholders()).toBe(0));
    expect(visible('dashboard-login-prompt')).toBe(true);
    await vi.advanceTimersByTimeAsync(SLOW_TRIPS_MS + 1000); // past SLOW_TRIPS_MS
    expect(document.getElementById('trips-slow')).toBeNull();
    expect(document.getElementById('today-widget')?.hasAttribute('hidden')).toBe(true);
  });

  it('the hint was wrong (signed out): the placeholders go and the sign-in prompt shows', async () => {
    window.localStorage.setItem(SESSION_HINT_KEY, String(Date.now()));
    // This tab session already tried the load-time recovery: an anonymous answer is final.
    window.sessionStorage.setItem(RECOVERY_ATTEMPT_KEY, String(Date.now()));
    const check = slowCheck();
    await loadDashboard();
    expect(placeholders()).toBeGreaterThan(0);
    await check.ready();
    check.answer(false);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(placeholders()).toBe(0));
    expect(visible('trips-grid')).toBe(false);
    expect(visible('dashboard-login-prompt')).toBe(true);
    expect(api.getMyTrips).not.toHaveBeenCalled();
  });

  it('a hint with an anonymous iframe answer starts the recovery and keeps the placeholders (no flash of signed-out)', async () => {
    window.localStorage.setItem(SESSION_HINT_KEY, String(Date.now()));
    const check = slowCheck();
    await loadDashboard();
    await check.ready();
    check.answer(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(placeholders()).toBeGreaterThan(0);
    expect(visible('dashboard-login-prompt')).toBe(false);
  });

  it('the hint was right: trips load once, only after the real answer', async () => {
    window.localStorage.setItem(SESSION_HINT_KEY, String(Date.now()));
    const check = slowCheck();
    await loadDashboard();
    expect(api.getMyTrips).not.toHaveBeenCalled();
    await check.ready();
    check.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(api.getMyTrips).toHaveBeenCalledTimes(1));
    // An empty list has one create action (inside the empty state), not a second one in the header.
    await vi.waitFor(() => expect(document.getElementById('empty-state-create-btn')).not.toBeNull());
    expect(visible('new-trip-btn')).toBe(false);
  });
});

// The flaky "a normal cold check keeps the placeholders" (CI run 53003858263): the failing DOM showed "Plan your first trip",
// the empty list of a signed-in page, with no GET /users/me in that test. An earlier test's copy of the page had answered
// late into the shared document. These two tests force that order: the first leaves its trip list on the way, the second
// answers it during its own run.
describe('a page from an earlier test never paints into the next one', () => {
  let lateTrips: ((trips: unknown[]) => void) | null = null;

  it('signs in, and its trip list is still on the way when the test ends', async () => {
    api.getMyTrips.mockImplementation(() => new Promise((r) => { lateTrips = r; }));
    const check = slowCheck();
    await loadDashboard();
    await check.ready();
    check.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(api.getMyTrips).toHaveBeenCalledTimes(1));
    expect(lateTrips).not.toBeNull();
  });

  it('the next test keeps its placeholders when that late list arrives', async () => {
    slowCheck();
    await loadDashboard();
    await vi.advanceTimersByTimeAsync(100);
    expect(placeholders()).toBeGreaterThan(0);
    lateTrips!([]); // the earlier page's answer, now
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(document.querySelector('.trips-empty'), 'an earlier page painted its empty list here').toBeNull();
    expect(placeholders()).toBeGreaterThan(0);
  });
});
