// Sign-out with a second tab open (real-stack-journeys test 5, CI run 53007130206): the account's
// `travelmap.passkeyCampaign.<sub>` key was left in localStorage after Sign out, which SESS-AUDIT-09 forbids. The only
// writer of that key is the campaign's prefs store, and it writes only while the shared session hint is set
// (passkeyCampaign.ts). These tests force each order of events that can set the hint again after sign-out cleared it
// and then write the key. keycloak-js and the cross-tab transport are faked as in auth-session.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as Array<Record<string, any>>,
  nextInit: [] as Array<() => Promise<boolean>>,
  // How the next updateToken() settles: 'ok' | 'invalid_grant' (400: keycloak-js clears the token) | 'network'
  refresh: 'ok' as 'ok' | 'invalid_grant' | 'network',
  registerFails: false,
  post: vi.fn(),
  listeners: [] as Array<(s: 'login' | 'logout') => void>,
}));

vi.mock('@/auth/crossTab', () => ({
  createAuthSignals: () => ({
    post: h.post,
    subscribe: (fn: (s: 'login' | 'logout') => void) => {
      h.listeners.push(fn);
      return () => { h.listeners.splice(h.listeners.indexOf(fn), 1); };
    },
  }),
}));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    token: string | undefined;
    refreshToken: string | undefined;
    tokenParsed: Record<string, unknown> | undefined;
    onTokenExpired?: () => void;
    onAuthLogout?: () => void;
    onAuthRefreshSuccess?: () => void;
    init = vi.fn(() => {
      const impl = h.nextInit.shift() ?? (() => Promise.resolve(false));
      return impl().then((auth) => {
        this.authenticated = auth;
        this.token = auth ? 'tok' : undefined;
        this.refreshToken = auth ? 'refresh' : undefined;
        return auth;
      });
    });
    login = vi.fn(async () => {});
    register = vi.fn(async () => { if (h.registerFails) throw new Error('no adapter'); });
    logout = vi.fn(async () => {});
    isTokenExpired = vi.fn(() => false);
    clearToken = vi.fn(() => {
      this.token = undefined;
      this.refreshToken = undefined;
      this.authenticated = false;
      this.onAuthLogout?.();
    });
    updateToken = vi.fn(async () => {
      if (h.refresh === 'ok') return true;
      if (h.refresh === 'invalid_grant') this.clearToken(); // what keycloak-js does after a 400
      throw new Error('refresh failed');
    });
    constructor() { h.instances.push(this as never); }
  },
}));

import * as auth from '@/auth/keycloak';
import { createPrefsStore, LOCAL_KEY_PREFIX } from '@/modules/passkeyCampaign';

const BASE = (import.meta.env.BASE_URL as string).replace(/\/?$/, '/');
const kc = () => auth.keycloak as unknown as Record<string, any>;
const flush = () => new Promise((r) => setTimeout(r, 0));

function at(pathAndQuery: string): void {
  window.history.replaceState(null, '', `${BASE}${pathAndQuery}`);
}

async function signedIn(): Promise<void> {
  h.nextInit.push(() => Promise.resolve(true));
  await auth.initKeycloak();
}

beforeEach(() => {
  h.instances.length = 0;
  h.nextInit.length = 0;
  h.listeners.length = 0;
  h.refresh = 'ok';
  h.registerFails = false;
  h.post.mockReset();
  window.sessionStorage.clear();
  window.localStorage.clear();
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  auth.__resetAuthForTests();
  auth.__setNavigateForTests(() => {});
  at('index.html');
});

afterEach(() => {
  vi.restoreAllMocks();
});


const KEY = LOCAL_KEY_PREFIX + 'kc-user-1';
const accountKeys = (): string[] =>
  Object.keys(localStorage).filter((k) => /^travelmap\.(passkeyCampaign|emailVerified|cooldown\.email-verify|queue|verified|aiKey)\./.test(k));

describe('after Sign out, no account key comes back', () => {
  it('path 1, this tab: a refresh that finishes while the page leaves for Keycloak does not let the campaign write again', async () => {
    await signedIn();
    const store = createPrefsStore('kc-user-1', null, vi.fn().mockResolvedValue(undefined));
    await auth.logout(); // hint dropped, keys cleared, navigation to end_session started (faked)
    kc()['onAuthRefreshSuccess'](); // a token refresh that was already on its way answers now
    await store.save({ shown: 1 } as never); // and the campaign records that it was shown
    expect(localStorage.getItem(KEY), 'campaign copy written after sign-out').toBeNull();
    expect(auth.hasSessionHint()).toBe(false);
  });

  it('path 2, the other tab: keys it wrote before it heard of the sign-out are gone once it hears', async () => {
    // This module is the second tab. The first tab signs out: it drops the shared hint and the keys.
    await signedIn();
    const store = createPrefsStore('kc-user-1', null, vi.fn().mockResolvedValue(undefined));
    localStorage.removeItem(auth.SESSION_HINT_KEY);
    for (const k of accountKeys()) localStorage.removeItem(k);
    // Before Keycloak has ended the session, this tab's own refresh still succeeds and sets the hint again...
    kc()['onAuthRefreshSuccess']();
    // ...so its campaign writes its copy back.
    await store.save({ shown: 1 } as never);
    // The first tab lands signed out and tells this one; the refresh is now refused.
    h.refresh = 'invalid_grant';
    for (const l of [...h.listeners]) l('logout');
    await flush();
    expect(auth.getAuthStatus()).toBe('anonymous');
    expect(accountKeys(), 'account keys left after the sign-out reached this tab').toEqual([]);
  });

  it('path 2, the tab that signed out: what another tab wrote during the redirect is swept when Keycloak returns', async () => {
    await signedIn();
    await auth.logout();
    localStorage.setItem(KEY, '{}'); // the other tab, between this logout and the return from Keycloak
    // The page Keycloak returns to: signed out, with the marker this tab left.
    auth.__resetAuthForTests();
    h.nextInit.push(() => Promise.resolve(false));
    await auth.initKeycloak();
    expect(h.post).toHaveBeenCalledWith('logout');
    expect(localStorage.getItem(KEY), 'key written by another tab during the redirect').toBeNull();
  });

  it('a sign-out that could not leave the page (keycloak-js threw) lets the session mark itself again', async () => {
    await signedIn();
    kc()['logout'].mockRejectedValueOnce(new Error('offline'));
    await expect(auth.logout()).rejects.toThrow('offline');
    kc()['onAuthRefreshSuccess']();
    expect(auth.hasSessionHint()).toBe(true);
  });

  it('a logout signal that turns out wrong (the session is alive) removes nothing', async () => {
    await signedIn();
    localStorage.setItem(KEY, '{}');
    h.refresh = 'ok';
    for (const l of [...h.listeners]) l('logout');
    await flush();
    expect(auth.getAuthStatus()).toBe('authenticated');
    expect(localStorage.getItem(KEY)).toBe('{}');
  });
});
