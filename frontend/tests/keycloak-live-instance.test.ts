// The calls that leave the page (logout, re-authentication) must use the LIVE keycloak-js instance,
// and a failed start must not leave Sign in dead for the rest of the page load.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  instances: [] as Array<{ init: ReturnType<typeof vi.fn>; login: ReturnType<typeof vi.fn>; logout: ReturnType<typeof vi.fn> }>,
  /** Answers of init() in creation order; the last one repeats. */
  answers: [false] as boolean[],
  failNextInit: false,
  failNextCtor: false,
  subscriber: null as null | ((s: 'login' | 'logout') => void),
}));

vi.mock('@/auth/crossTab', () => ({
  createAuthSignals: () => ({
    post: vi.fn(),
    subscribe: (fn: (s: 'login' | 'logout') => void) => {
      h.subscriber = fn;
      return () => { h.subscriber = null; };
    },
  }),
}));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    token: string | undefined;
    refreshToken: string | undefined;
    tokenParsed: Record<string, unknown> | undefined;
    index = h.instances.length;
    init = vi.fn(async () => {
      if (h.failNextInit) {
        h.failNextInit = false;
        throw new Error('adapter could not start');
      }
      const ok = h.answers[Math.min(this.index, h.answers.length - 1)] ?? false;
      this.authenticated = ok;
      if (ok) {
        this.token = 'tok';
        this.refreshToken = 'refresh';
        this.tokenParsed = { sub: 'u1', email: 'a@b.test' };
      }
      return ok;
    });
    login = vi.fn(async () => undefined);
    logout = vi.fn(async () => undefined);
    updateToken = vi.fn(async () => true);
    isTokenExpired = vi.fn(() => false);
    clearToken = vi.fn();
    constructor() {
      if (h.failNextCtor) {
        h.failNextCtor = false;
        throw new Error('could not start');
      }
      h.instances.push(this as never);
    }
  },
}));

import * as auth from '@/auth/keycloak';

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  window.history.replaceState(null, '', '/tplan/kyoto.html');
  h.instances.length = 0;
  h.answers = [false];
  h.failNextInit = false;
  h.failNextCtor = false;
  h.subscriber = null;
  auth.__resetAuthForTests();
});

describe('logout and re-authentication use the live instance', () => {
  it('after another tab signed in (the recheck adopts a newer instance), Sign out goes through that one', async () => {
    h.answers = [false, true]; // first check: signed out; the recheck after the other tab's login: signed in
    await auth.initKeycloak();
    expect(auth.getAuthStatus()).toBe('anonymous');
    h.subscriber?.('login');
    await vi.waitFor(() => expect(auth.getAuthStatus()).toBe('authenticated'));
    expect(h.instances).toHaveLength(2);

    await auth.logout();
    expect(h.instances[1]!.logout).toHaveBeenCalledTimes(1); // the one holding the tokens (id_token_hint)
    expect(h.instances[0]!.logout).not.toHaveBeenCalled();
  });

  it('reauthenticate() takes the e-mail login hint from the live instance', async () => {
    h.answers = [false, true];
    await auth.initKeycloak();
    h.subscriber?.('login');
    await vi.waitFor(() => expect(auth.getAuthStatus()).toBe('authenticated'));
    await auth.reauthenticate();
    expect(h.instances[1]!.login).toHaveBeenCalledWith(expect.objectContaining({ loginHint: 'a@b.test', prompt: 'login' }));
    expect(h.instances[0]!.login).not.toHaveBeenCalled();
  });
});

describe('a failed start does not kill Sign in', () => {
  it('the next click starts a fresh attempt', async () => {
    h.failNextCtor = true;
    await expect(auth.login('https://app.test/tplan/dashboard.html')).rejects.toThrow(/could not start/);
    await expect(auth.login('https://app.test/tplan/dashboard.html')).resolves.toBeUndefined();
    expect(h.instances.at(-1)!.login).toHaveBeenCalledTimes(1);
  });
});
