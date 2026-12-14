// QA follow-up (findings 3 + 4): shared "sign-in service unavailable" UI, i18n strings, the
// landing page wiring and the dashboard states. Real auth module, mocked keycloak-js.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  nextInit: [] as Array<() => Promise<boolean>>,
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

import * as auth from '@/auth/keycloak';
import { authLocale, authText, AUTH_LOCALES, type AuthMessageKey } from '@/auth/authMessages';
import * as ui from '@/auth/authStatusUI';
import { initOfflineBanner, OFFLINE_BANNER_ID } from '@/modules/offlineBanner';

function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => online });
}

function setLanguages(langs: string[]): void {
  Object.defineProperty(window.navigator, 'languages', { configurable: true, get: () => langs });
}

beforeEach(() => {
  vi.useFakeTimers();
  setOnline(true);
  // The session hint of an earlier test would start the load-time recovery (prompt=none).
  window.localStorage.clear();
  window.sessionStorage.clear();
  setLanguages(['en-US']);
  h.nextInit.length = 0;
  auth.__resetAuthForTests();
  ui.__resetAuthUIForTests();
  document.body.innerHTML = '<main id="main-content"><div class="page-card" id="content"><h1>My Trips</h1></div></main>';
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// i18n
// ---------------------------------------------------------------------------

describe('authMessages', () => {
  const keys: AuthMessageKey[] = [
    'unavailableTitle', 'unavailableBody', 'offlineBody', 'stillUnavailable', 'retry',
    'retrying', 'home', 'checking', 'notice', 'dismiss',
  ];

  it('supports English and Spanish', () => {
    expect(AUTH_LOCALES.sort()).toEqual(['en', 'es']);
  });

  it.each(keys)('%s is translated in both languages', (key) => {
    expect(authText(key, 'en').length).toBeGreaterThan(0);
    expect(authText(key, 'es').length).toBeGreaterThan(0);
    if (key !== 'dismiss') expect(authText(key, 'es')).not.toBe(authText(key, 'en'));
  });

  it('picks the first supported browser language, English otherwise', () => {
    expect(authLocale(['es-AR', 'en'])).toBe('es');
    expect(authLocale(['fr-FR', 'en-GB'])).toBe('en');
    expect(authLocale(['de'])).toBe('en');
    expect(authLocale([])).toBe('en');
  });
});

// ---------------------------------------------------------------------------
// Full-page state
// ---------------------------------------------------------------------------

describe('showAuthUnavailableState', () => {
  it('renders an accessible error state and hides (not removes) the page', () => {
    ui.showAuthUnavailableState();
    const section = document.getElementById('auth-unavailable')!;
    expect(section).not.toBeNull();
    expect(section.lang).toBe('en');
    expect(section.getAttribute('aria-labelledby')).toBe('auth-unavailable-title');
    expect(section.querySelector('[role="alert"] h1')?.textContent).toBe("Can't reach the sign-in service");
    const retry = section.querySelector('button')!;
    expect(retry.textContent).toBe('Retry');
    expect(retry.type).toBe('button');
    const home = section.querySelector('a')!;
    expect(home.getAttribute('href')).toMatch(/index\.html\?home$/);
    expect(section.querySelector('[role="status"]')).not.toBeNull();

    const content = document.getElementById('content')!;
    expect(content.hidden).toBe(true);
    // Only one visible h1 on the page.
    const visibleH1 = [...document.querySelectorAll('h1')].filter((x) => !x.closest('[hidden]'));
    expect(visibleH1).toHaveLength(1);
  });

  it('is idempotent and restores the page on clear', () => {
    ui.showAuthUnavailableState();
    ui.showAuthUnavailableState();
    expect(document.querySelectorAll('#auth-unavailable')).toHaveLength(1);
    ui.clearAuthUnavailableState();
    expect(document.getElementById('auth-unavailable')).toBeNull();
    expect(document.getElementById('content')!.hidden).toBe(false);
  });

  it('does not unhide elements that were already hidden by the page', () => {
    const prompt = document.createElement('div');
    prompt.hidden = true;
    document.getElementById('main-content')!.append(prompt);
    ui.showAuthUnavailableState();
    ui.clearAuthUnavailableState();
    expect(prompt.hidden).toBe(true);
  });

  it('uses Spanish for Spanish browsers', () => {
    setLanguages(['es-AR']);
    ui.showAuthUnavailableState();
    const section = document.getElementById('auth-unavailable')!;
    expect(section.lang).toBe('es');
    expect(section.querySelector('h1')?.textContent).toBe(authText('unavailableTitle', 'es'));
    expect(section.querySelector('button')?.textContent).toBe('Reintentar');
  });

  it('explains offline separately', async () => {
    setOnline(false);
    await auth.initKeycloak().catch(() => {});
    ui.showAuthUnavailableState();
    expect(document.querySelector('.auth-unavailable-body')?.textContent).toBe(authText('offlineBody', 'en'));
  });

  it('offline: says "You\'re offline" (not "Can\'t reach the sign-in service") and keeps Retry and Back to home (V4-05)', async () => {
    setOnline(false);
    await auth.initKeycloak().catch(() => {});
    ui.showAuthUnavailableState();
    expect(document.querySelector('#auth-unavailable h1')?.textContent).toBe("You're offline");
    expect(document.getElementById('auth-unavailable-retry')?.textContent).toBe('Retry');
    expect(document.querySelector('.auth-unavailable-actions a')?.textContent).toBe('Back to home');
  });

  it('online but the service is down: keeps the sign-in title', async () => {
    h.nextInit.push(() => Promise.reject(new Error('down')));
    await auth.initKeycloak().catch(() => {});
    ui.showAuthUnavailableState();
    expect(document.querySelector('#auth-unavailable h1')?.textContent).toBe("Can't reach the sign-in service");
  });

  it('Retry: rapid clicks start one attempt; failure re-enables and announces', async () => {
    h.nextInit.push(() => Promise.reject(new Error('down')));
    await auth.initKeycloak().catch(() => {});
    ui.showAuthUnavailableState();
    const btn = document.getElementById('auth-unavailable-retry') as HTMLButtonElement;

    h.nextInit.push(() => Promise.reject(new Error('still down')));
    btn.click(); btn.click(); btn.click();
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(btn.textContent).toBe('Retrying…');
    await vi.advanceTimersByTimeAsync(0);
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('Retry');
    expect(document.querySelector('.auth-unavailable-status')?.textContent).toBe('Still no response from the sign-in service.');
    expect(auth.getAuthStatus()).toBe('unavailable');
  });

  it('Retry that hangs is bounded: button comes back after the timeout', async () => {
    h.nextInit.push(() => Promise.reject(new Error('down')));
    await auth.initKeycloak().catch(() => {});
    ui.showAuthUnavailableState();
    const btn = document.getElementById('auth-unavailable-retry') as HTMLButtonElement;
    btn.click(); // next init hangs forever
    await vi.advanceTimersByTimeAsync(auth.AUTH_INIT_TIMEOUT_MS);
    expect(btn.disabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Notice
// ---------------------------------------------------------------------------

describe('showAuthNotice', () => {
  it('is a non-blocking status with Retry and a labelled Dismiss', () => {
    ui.showAuthNotice();
    const notice = document.getElementById('auth-notice')!;
    expect(notice.getAttribute('role')).toBe('status');
    expect(document.getElementById('content')!.hidden).toBe(false); // page untouched
    expect(notice.querySelector('.auth-notice-retry')?.textContent).toBe('Retry');
    const dismiss = notice.querySelector('.auth-notice-dismiss') as HTMLButtonElement;
    expect(dismiss.getAttribute('aria-label')).toBe('Dismiss');
    dismiss.click();
    expect(document.getElementById('auth-notice')).toBeNull();
    ui.showAuthNotice();
    expect(document.getElementById('auth-notice')).toBeNull(); // stays dismissed
  });

  it('never duplicates', () => {
    ui.showAuthNotice();
    ui.showAuthNotice();
    expect(document.querySelectorAll('#auth-notice')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// UX-14: one message per cause while offline
// ---------------------------------------------------------------------------

describe('offline is said once (UX-14)', () => {
  let stopBanner: (() => void) | null = null;
  const banner = (): string => document.getElementById(OFFLINE_BANNER_ID)?.textContent ?? '';
  const go = (online: boolean): void => {
    setOnline(online);
    window.dispatchEvent(new Event(online ? 'online' : 'offline'));
  };
  beforeEach(() => { stopBanner = initOfflineBanner(); });
  afterEach(() => { stopBanner?.(); stopBanner = null; });

  it('landing offline: the banner says it, the sign-in notice is not stacked under it', async () => {
    document.body.insertAdjacentHTML('beforeend', '<button id="landing-login-btn" type="button">Sign in</button>');
    setOnline(false);
    window.dispatchEvent(new Event('offline'));
    const { initLanding } = await import('@/pages/landing');
    initLanding(vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(auth.getAuthStatus()).toBe('unavailable');
    expect(banner()).toContain('You are offline');
    expect(document.getElementById('auth-notice')).toBeNull();
    // Back online, Keycloak retries by itself; still no answer: now the notice is the one message.
    go(true);
    await vi.advanceTimersByTimeAsync(auth.AUTH_INIT_TIMEOUT_MS);
    expect(banner()).toBe('');
    expect(document.getElementById('auth-notice')).not.toBeNull();
  });

  it('the notice leaves when the connection drops and comes back with it while sign-in is still down', async () => {
    h.nextInit.push(() => Promise.reject(new Error('down')));
    await auth.initKeycloak().catch(() => {});
    ui.showAuthNotice();
    expect(document.getElementById('auth-notice')).not.toBeNull();
    go(false);
    expect(document.getElementById('auth-notice')).toBeNull();
    expect(banner()).toContain('You are offline');
    go(true);
    expect(document.getElementById('auth-notice')).not.toBeNull();
    expect(banner()).toBe('');
  });

  it('a gated page offline: its own state (with the saved trips) says it, the banner stays empty', async () => {
    setOnline(false);
    window.dispatchEvent(new Event('offline'));
    expect(banner()).toContain('You are offline');
    await auth.initKeycloak().catch(() => {});
    ui.showAuthUnavailableState();
    expect(document.querySelector('#auth-unavailable h1')?.textContent).toBe("You're offline");
    expect(banner()).toBe('');
    ui.clearAuthUnavailableState();
    expect(banner()).toContain('You are offline'); // the page's state is gone: the banner speaks again
  });

  it('the state follows the connection while it is up, so hiding the banner never hides that it went offline', async () => {
    h.nextInit.push(() => Promise.reject(new Error('down')));
    await auth.initKeycloak().catch(() => {});
    ui.showAuthUnavailableState();
    expect(document.querySelector('#auth-unavailable h1')?.textContent).toBe("Can't reach the sign-in service");
    go(false);
    expect(document.querySelector('#auth-unavailable h1')?.textContent).toBe("You're offline");
    expect(banner()).toBe('');
  });
});

// ---------------------------------------------------------------------------
// watchAuth
// ---------------------------------------------------------------------------

describe('watchAuth', () => {
  it('routes timeout then late success, once each', async () => {
    let resolve!: (v: boolean) => void;
    h.nextInit.push(() => new Promise<boolean>((r) => { resolve = r; }));
    const handlers = { unavailable: vi.fn(), authenticated: vi.fn(), anonymous: vi.fn() };
    ui.watchAuth(handlers);
    await vi.advanceTimersByTimeAsync(auth.AUTH_INIT_TIMEOUT_MS);
    expect(handlers.unavailable).toHaveBeenCalledTimes(1);
    resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(handlers.authenticated).toHaveBeenCalledTimes(1);
    expect(handlers.anonymous).not.toHaveBeenCalled();
  });

  it('joins an auth check that already finished', async () => {
    h.nextInit.push(() => Promise.resolve(false));
    await auth.initKeycloak();
    const anonymous = vi.fn();
    ui.watchAuth({ anonymous });
    await vi.advanceTimersByTimeAsync(0);
    expect(anonymous).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Landing
// ---------------------------------------------------------------------------

describe('landing', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main id="main-content">
        <section class="landing-hero" id="landing-hero"><h1>Your next trip</h1>
          <button id="landing-login-btn" type="button">Sign in</button></section>
      </main>`;
  });

  it('never hides the hero and shows the notice once Keycloak times out', async () => {
    const { initLanding } = await import('@/pages/landing');
    const navigate = vi.fn();
    initLanding(navigate);
    const hero = document.getElementById('landing-hero')!;
    expect(hero.hidden || hero.classList.contains('is-hidden')).toBe(false);
    expect(document.getElementById('landing-loading')).toBeNull();
    await vi.advanceTimersByTimeAsync(auth.AUTH_INIT_TIMEOUT_MS);
    expect(document.getElementById('auth-notice')).not.toBeNull();
    expect(hero.hidden).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('late success redirects to the dashboard (exactly once)', async () => {
    let resolve!: (v: boolean) => void;
    h.nextInit.push(() => new Promise<boolean>((r) => { resolve = r; }));
    const { initLanding } = await import('@/pages/landing');
    const navigate = vi.fn();
    initLanding(navigate);
    await vi.advanceTimersByTimeAsync(auth.AUTH_INIT_TIMEOUT_MS + 2000);
    resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate.mock.calls[0]![0]).toMatch(/dashboard\.html$/);
    expect(document.getElementById('auth-notice')).toBeNull();
  });

  it('signed out: no notice, no redirect', async () => {
    h.nextInit.push(() => Promise.resolve(false));
    const { initLanding } = await import('@/pages/landing');
    const navigate = vi.fn();
    initLanding(navigate);
    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('auth-notice')).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  describe('Home link (?home) keeps a signed-in visitor on the landing page', () => {
    const at = (search: string) =>
      window.history.replaceState(null, '', `${window.location.pathname}${search}`);
    afterEach(() => at(''));

    it('?home: no redirect, "Sign in" becomes a dashboard shortcut', async () => {
      at('?home');
      h.nextInit.push(() => Promise.resolve(true));
      const { initLanding } = await import('@/pages/landing');
      const navigate = vi.fn();
      initLanding(navigate);
      await vi.advanceTimersByTimeAsync(0);
      expect(navigate).not.toHaveBeenCalled();
      expect(document.getElementById('landing-login-btn')!.textContent).toBe('Go to dashboard');
    });

    it('?home with a hash and extra params still stays', async () => {
      at('?utm=x&home=1#demo');
      h.nextInit.push(() => Promise.resolve(true));
      const { initLanding } = await import('@/pages/landing');
      const navigate = vi.fn();
      initLanding(navigate);
      await vi.advanceTimersByTimeAsync(0);
      expect(navigate).not.toHaveBeenCalled();
    });

    it('without the marker a signed-in visit still goes to the dashboard', async () => {
      at('');
      h.nextInit.push(() => Promise.resolve(true));
      const { initLanding } = await import('@/pages/landing');
      const navigate = vi.fn();
      initLanding(navigate);
      await vi.advanceTimersByTimeAsync(0);
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('the marker restored while the answer is pending (prompt=none round trip) still stays', async () => {
      // Keycloak returns to the bare registered page; auth restores the remembered ?home with
      // history.replaceState just before it answers (finishLoginRedirect). The landing must read
      // the marker at the answer, not at page load.
      at('');
      h.nextInit.push(() => { at('?home'); return Promise.resolve(true); });
      const { initLanding } = await import('@/pages/landing');
      const navigate = vi.fn();
      initLanding(navigate);
      await vi.advanceTimersByTimeAsync(0);
      expect(navigate).not.toHaveBeenCalled();
      expect(document.getElementById('landing-login-btn')!.textContent).toBe('Go to dashboard');
    });

    it('?home with Keycloak down: notice, no redirect', async () => {
      at('?home');
      const { initLanding } = await import('@/pages/landing');
      const navigate = vi.fn();
      initLanding(navigate);
      await vi.advanceTimersByTimeAsync(auth.AUTH_INIT_TIMEOUT_MS);
      expect(document.getElementById('auth-notice')).not.toBeNull();
      expect(navigate).not.toHaveBeenCalled();
    });

    it('isHomeIntent / HOME_HREF', () => {
      expect(auth.isHomeIntent('?home')).toBe(true);
      expect(auth.isHomeIntent('?homepage=1')).toBe(false);
      expect(auth.isHomeIntent('')).toBe(false);
      expect(auth.HOME_HREF).toBe('index.html?home');
    });
  });
});
