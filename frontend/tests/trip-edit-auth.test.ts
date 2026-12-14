// Review S1: trip-edit must not treat a slow or down Keycloak as "signed out".
// Real trip-edit.ts + auth modules, mocked keycloak-js and API client; fresh module graph per test.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const h = vi.hoisted(() => ({
  nextInit: [] as Array<() => Promise<boolean>>,
  inits: 0,
  logins: [] as string[],
  loginFails: false,
}));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    token: string | undefined;
    tokenParsed: Record<string, unknown> | undefined;
    didInitialize = false;
    init = vi.fn(() => {
      if (this.didInitialize) throw new Error("A 'Keycloak' instance can only be initialized once.");
      this.didInitialize = true;
      h.inits++;
      const impl = h.nextInit.shift() ?? (() => new Promise<boolean>(() => {}));
      return impl().then((auth) => {
        this.authenticated = auth;
        this.token = auth ? 'tok' : undefined;
        this.tokenParsed = auth ? { sub: 'user-1', name: 'Test User' } : undefined;
        return auth;
      });
    });
    login = vi.fn(async (opts: { redirectUri: string }) => {
      if (h.loginFails) throw new Error('adapter failed');
      h.logins.push(opts.redirectUri);
    });
    isTokenExpired = vi.fn(() => false);
    updateToken = vi.fn(async () => true);
  },
}));

vi.mock('@/components/Navbar', () => ({}));

const sections = vi.hoisted(() => ({ mountEditor: vi.fn() }));
vi.mock('@/pages/trip-edit/app', () => ({ mountEditor: sections.mountEditor }));

const api = vi.hoisted(() => ({
  getTrip: vi.fn(),
  apiUrl: (p: string) => `http://localhost:8787/api${p}`,
}));
vi.mock('@/api/client', () => api);

// FP-01: the changes this device keeps for a trip (IndexedDB in the browser; a number here).
const kept = vi.hoisted(() => ({ count: vi.fn(async (_account: string, _trip: string) => 0) }));
vi.mock('@/pages/trip-edit/outbox', async (orig) => ({ ...(await orig<object>()), keptChangeCount: kept.count }));

const BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'trip-edit.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

let redirects: string[] = [];

async function loadPage(search = '?tripId=7'): Promise<void> {
  window.history.replaceState(null, '', `/tplan/trip-edit.html${search}`);
  vi.resetModules();
  const mod = await import('@/pages/trip-edit');
  mod.initTripEdit((url) => redirects.push(url));
}

const visible = (id: string): boolean => {
  const node = document.getElementById(id);
  return !!node && !node.closest('[hidden]');
};

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  h.nextInit.length = 0;
  h.inits = 0;
  h.logins.length = 0;
  h.loginFails = false;
  window.sessionStorage.clear();
  redirects = [];
  api.getTrip.mockReset().mockResolvedValue({ id: 7, name: 'Trip', destinations: [] });
  kept.count.mockReset().mockResolvedValue(0);
  sections.mountEditor.mockReset();
  document.body.innerHTML = BODY;
  document.body.className = '';
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('trip-edit auth handling (S1)', () => {
  it('Keycloak slower than the init timeout: error state with Retry, no redirect, no API call', async () => {
    await loadPage();
    await vi.advanceTimersByTimeAsync(4000);

    expect(visible('auth-unavailable')).toBe(true);
    expect(document.getElementById('auth-unavailable-retry')).not.toBeNull();
    expect(document.body.classList.contains('ready')).toBe(true); // the state is visible, not opacity 0
    expect(redirects).toEqual([]);
    expect(api.getTrip).not.toHaveBeenCalled();
  });

  it('late success after the timeout loads the editor exactly once and clears the error', async () => {
    let resolveInit!: (v: boolean) => void;
    h.nextInit.push(() => new Promise<boolean>((r) => { resolveInit = r; }));
    await loadPage();
    await vi.advanceTimersByTimeAsync(4000);
    expect(visible('auth-unavailable')).toBe(true);

    resolveInit(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('auth-unavailable')).toBeNull();
    expect(api.getTrip).toHaveBeenCalledTimes(1);
    expect(api.getTrip).toHaveBeenCalledWith('7');
    expect(sections.mountEditor).toHaveBeenCalledTimes(1);
    expect(visible('te-workspace')).toBe(true);
    expect(redirects).toEqual([]);
  });

  it('hard failure (Keycloak errors): error state, and Retry that succeeds loads the editor', async () => {
    h.nextInit.push(() => Promise.reject(new Error('500 from Keycloak')));
    await loadPage();
    await vi.advanceTimersByTimeAsync(0);
    expect(visible('auth-unavailable')).toBe(true);
    expect(redirects).toEqual([]);

    h.nextInit.push(() => Promise.resolve(true));
    (document.getElementById('auth-unavailable-retry') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('auth-unavailable')).toBeNull();
    expect(api.getTrip).toHaveBeenCalledTimes(1);
    expect(h.inits).toBe(2);
  });

  it('genuinely signed out: starts sign-in that comes back to this trip, no API call', async () => {
    h.nextInit.push(() => Promise.resolve(false));
    await loadPage();
    await vi.advanceTimersByTimeAsync(0);
    // Keycloak gets a registered page (no query string); the editor URL waits in sessionStorage.
    expect(h.logins).toHaveLength(1);
    expect(h.logins[0]).toMatch(/\/dashboard\.html$/);
    expect(window.sessionStorage.getItem('travelmap.auth.returnTo')).toContain('trip-edit.html?tripId=7');
    expect(redirects).toEqual([]);
    expect(api.getTrip).not.toHaveBeenCalled();
    expect(document.getElementById('auth-unavailable')).toBeNull();
  });

  it('signed out and the login redirect cannot start: falls back to the dashboard', async () => {
    h.loginFails = true;
    h.nextInit.push(() => Promise.resolve(false));
    await loadPage();
    await vi.advanceTimersByTimeAsync(0);
    expect(redirects).toHaveLength(1);
    expect(redirects[0]).toMatch(/dashboard\.html$/);
  });

  it('signed out without a tripId: the dashboard (nothing to come back to)', async () => {
    h.nextInit.push(() => Promise.resolve(false));
    await loadPage('');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.logins).toEqual([]);
    expect(redirects).toHaveLength(1);
    expect(redirects[0]).toMatch(/dashboard\.html$/);
  });

  it('signed in without a tripId: redirects to the dashboard', async () => {
    h.nextInit.push(() => Promise.resolve(true));
    await loadPage('');
    await vi.advanceTimersByTimeAsync(0);
    expect(redirects).toHaveLength(1);
    expect(redirects[0]).toMatch(/dashboard\.html$/);
    expect(api.getTrip).not.toHaveBeenCalled();
  });

  it('signed in with ?new=1: opens a blank editor, no API call', async () => {
    h.nextInit.push(() => Promise.resolve(true));
    await loadPage('?new=1');
    await vi.advanceTimersByTimeAsync(0);
    expect(sections.mountEditor).toHaveBeenCalledWith({ trip: null });
    expect(api.getTrip).not.toHaveBeenCalled();
    expect(redirects).toEqual([]);
  });

  it('signed out with ?new=1: sign-in that returns to the new-trip editor', async () => {
    h.nextInit.push(() => Promise.resolve(false));
    await loadPage('?new=1');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.logins).toHaveLength(1);
    expect(window.sessionStorage.getItem('travelmap.auth.returnTo')).toContain('trip-edit.html?new=1');
  });

  it('signed in: loads the trip once', async () => {
    h.nextInit.push(() => Promise.resolve(true));
    await loadPage();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getTrip).toHaveBeenCalledTimes(1);
    expect(sections.mountEditor).toHaveBeenCalledWith({ trip: expect.objectContaining({ id: 7 }) });
    expect(document.body.classList.contains('ready')).toBe(true);
    expect(redirects).toEqual([]);
  });

  it('offline, the trip cannot load but this device keeps 2 changes for it: one toast says they are safe, then My trips', async () => {
    h.nextInit.push(() => Promise.resolve(true));
    // The connection dropped after sign-in: the fetch fails as a network failure (a TypeError).
    api.getTrip.mockRejectedValue(new TypeError('Failed to fetch'));
    kept.count.mockResolvedValue(2);
    await loadPage();
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.count).toHaveBeenCalledWith('user-1', '7');
    const msgs = Array.from(document.querySelectorAll('#toast-container .toast-msg')).map((n) => n.textContent);
    expect(msgs).toEqual(['You are offline and the trip could not open. 2 changes stay saved on this device and go out the next time you open the trip with a connection.']);
    // A longer sentence gets the time to be read before the page moves on.
    await vi.advanceTimersByTimeAsync(1500);
    expect(redirects).toEqual([]);
    await vi.advanceTimersByTimeAsync(4600);
    expect(redirects).toHaveLength(1);
  });

  it('a load error with nothing kept (or online) keeps the short toast and the quick return', async () => {
    h.nextInit.push(() => Promise.resolve(true));
    api.getTrip.mockRejectedValue(Object.assign(new Error('500'), { status: 500 }));
    await loadPage();
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.count).not.toHaveBeenCalled();
    expect(document.querySelector('#toast-container .toast-msg')!.textContent).toBe('Could not load trip — returning to dashboard');
    await vi.advanceTimersByTimeAsync(1500);
    expect(redirects).toHaveLength(1);
  });
});
