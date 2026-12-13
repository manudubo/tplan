// FEWER-DOCUMENTS-SESSION-CHECKS.md, CL 5: the dashboard can be torn down and started again inside a living document.
// The real dashboard.ts on the real dashboard.html body, signed in (mocked keycloak-js), the API mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { trackPageListeners, type PageListenerTracker } from './helpers/pageListeners';

const h = vi.hoisted(() => ({ tripsAnswer: null as null | (() => Promise<unknown>) }));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    token: string | undefined;
    tokenParsed: Record<string, unknown> | undefined;
    refreshToken = 'r';
    init = vi.fn(async () => {
      this.authenticated = true;
      this.token = 'tok';
      this.tokenParsed = { sub: 'user-1', name: 'Test User', email: 'a@b.c' };
      return true;
    });
    login = vi.fn(async () => undefined);
    logout = vi.fn(async () => undefined);
    clearToken = vi.fn();
    isTokenExpired = vi.fn(() => false);
    updateToken = vi.fn(async () => true);
  },
}));
vi.mock('@/components/Navbar', () => ({}));
vi.mock('@/components/SearchBar', () => ({}));

const api = vi.hoisted(() => ({
  getMe: vi.fn(),
  getMyTrips: vi.fn(),
  apiUrl: (p: string) => `http://localhost:8787/api${p}`,
}));
vi.mock('@/api/client', async (orig) => ({ ...(await orig<object>()), ...api }));

const BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'dashboard.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();

const trip = (id: number, name: string) => ({
  id, user_id: 1, name, description: null, start_date: '2027-02-22', end_date: '2027-03-02', cover_image_url: null,
  is_public: false, public_slug: null, countries: ['JP'], transits: [], role: 'owner', destinations: [],
});

const me = { id: 1, email: 'a@b.c', email_verified: true, name: 'Test User', preferences: {}, onboarding: { is_new: false } };

let tracker: PageListenerTracker;
let running: typeof import('@/pages/dashboard') | null = null;
const tick = async (n = 30): Promise<void> => { for (let i = 0; i < n; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

async function loadPage(): Promise<typeof import('@/pages/dashboard')> {
  vi.resetModules();
  const mod = await import('@/pages/dashboard');
  running = mod;
  await tick(); await tick();
  return mod;
}

/** What stays on the document after the page is gone, on purpose (the shell, not the page). */
// commandPalette/launcher: the Ctrl/Cmd+K shortcut belongs to the shell (the top bar), it must survive a handoff between pages.
const DOCUMENT_LEVEL = /offlineBanner|storagePersist|swRegister|theme\.ts|toast\.ts|i18n|authStatusUI|crossTab|keycloak|sessionTiming|viewportKeyboard|inAppBanner|formNormalization|ai\/keyStore|installCapture|commandPalette\/launcher|dashboard\.ts.*pageshow/;

beforeEach(() => {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  window.sessionStorage.clear();
  window.localStorage.clear();
  api.getMe.mockReset().mockResolvedValue(me);
  api.getMyTrips.mockReset().mockImplementation(() => (h.tripsAnswer ? h.tripsAnswer() : Promise.resolve([trip(1, 'Japan 2027')])));
  h.tripsAnswer = null;
  document.body.innerHTML = BODY;
  document.body.className = '';
  window.history.replaceState(null, '', '/tplan/dashboard.html');
  tracker = trackPageListeners();
});

afterEach(() => {
  running?.teardownDashboard();
  running = null;
  tracker.stop();
  document.body.innerHTML = '';
});

const left = (): string[] => tracker.live().filter((r) => !DOCUMENT_LEVEL.test(r.where)).map((r) => `${r.type} <- ${r.where.split('\n')[2]?.trim()}`);

describe('teardownDashboard()', () => {
  it('the page really loaded the trips (so the teardown below has something to stop)', async () => {
    await loadPage();
    expect(document.querySelector('.container')?.textContent).toContain('Japan 2027');
  });

  it('leaves no window or document listener behind, and is idempotent', async () => {
    const page = await loadPage();
    page.teardownDashboard();
    expect(() => page.teardownDashboard()).not.toThrow();
    await tick();
    expect(left()).toEqual([]);
  });

  it('drops a list that answers after the teardown (nothing is drawn any more)', async () => {
    let answer!: (v: unknown) => void;
    h.tripsAnswer = () => new Promise((r) => { answer = r; });
    const page = await loadPage();
    page.teardownDashboard();
    // The DOM stays on purpose (the caller removes it): with the guard the late answer must not draw into it.
    answer([trip(1, 'Japan 2027')]);
    await tick();
    expect(document.querySelector('.container')?.textContent).not.toContain('Japan 2027');
  });

  it('refuses to be left in place while a dialog is open or a trip is being created (settle says no)', async () => {
    await loadPage();
    const { currentView } = await import('@/modules/appViews');
    const view = currentView()!;
    expect(view.name).toBe('dashboard');
    expect(await view.settle!()).toBe(true);
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    dialog.setAttribute('open', '');
    expect(await view.settle!()).toBe(false);
    dialog.remove();
  });
});

describe('mountDashboard() after a teardown', () => {
  const swapBack = (): void => { document.body.innerHTML = BODY; };

  it('starts again on a fresh shell and draws the trips once more', async () => {
    const page = await loadPage();
    page.teardownDashboard();
    swapBack();
    expect(document.querySelector('.container')?.textContent).not.toContain('Japan 2027');
    api.getMyTrips.mockClear();
    page.mountDashboard();
    await tick(); await tick();
    expect(api.getMyTrips).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.container')?.textContent).toContain('Japan 2027');
  });

  it('mounting twice without a teardown does nothing the second time', async () => {
    const page = await loadPage();
    api.getMyTrips.mockClear();
    page.mountDashboard();
    await tick();
    expect(api.getMyTrips).not.toHaveBeenCalled();
  });

  it('a full cycle leaves nothing listening', async () => {
    const page = await loadPage();
    for (let i = 0; i < 2; i++) {
      page.teardownDashboard();
      swapBack();
      page.mountDashboard();
      await tick(); await tick();
    }
    page.teardownDashboard();
    await tick();
    expect(left()).toEqual([]);
  });

  it('an answer asked for by the first run is dropped even though the page is running again', async () => {
    const calls: Array<(v: unknown) => void> = [];
    h.tripsAnswer = () => new Promise((r) => { calls.push(r); });
    const page = await loadPage();
    const first = calls[0]!;
    page.teardownDashboard();
    swapBack();
    page.mountDashboard();
    await tick(); await tick();
    expect(calls).toHaveLength(2);
    first([trip(1, 'First run')]); // arrives while the second run waits
    await tick();
    expect(document.querySelector('.container')?.textContent).not.toContain('First run');
    calls[1]!([trip(2, 'Second run')]);
    await tick();
    expect(document.querySelector('.container')?.textContent).toContain('Second run');
  });
});
