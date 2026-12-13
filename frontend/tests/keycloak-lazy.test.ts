// keycloak-js is loaded on demand, and an anonymous visitor of a public page with no session hint
// costs Keycloak nothing (P2). Everyone else must behave as before: the hint, the account pages
// and the return from a login each still start the session check at once.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  /** How many times the keycloak-js module was evaluated (i.e. downloaded, in a browser). */
  loads: 0,
  instances: [] as Array<{ init: ReturnType<typeof vi.fn>; login: ReturnType<typeof vi.fn>; register: ReturnType<typeof vi.fn> }>,
}));

/** The keycloak-js stand-in; registered afresh per test so `loads` counts real evaluations. */
const keycloakJsFactory = (): Record<string, unknown> => {
  h.loads += 1;
  return {
    default: class FakeKeycloak {
      authenticated = false;
      token: string | undefined;
      refreshToken = 'refresh';
      init = vi.fn(async () => false);
      login = vi.fn(async () => undefined);
      logout = vi.fn(async () => undefined);
      register = vi.fn(async () => undefined);
      updateToken = vi.fn(async () => false);
      isTokenExpired = vi.fn(() => true);
      constructor() {
        h.instances.push(this);
      }
    },
  };
};

type Auth = typeof import('@/auth/keycloak');

async function freshAuth(): Promise<Auth> {
  vi.resetModules();
  vi.doMock('keycloak-js', keycloakJsFactory);
  h.loads = 0;
  h.instances.length = 0;
  return import('@/auth/keycloak');
}

function visit(path: string, hash = ''): void {
  window.history.replaceState(null, '', `/tplan/${path}${hash}`);
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  visit('tokyo.html');
});

describe('keycloak-js is not part of the module graph until needed', () => {
  it('importing the auth module does not load keycloak-js', async () => {
    await freshAuth();
    expect(h.loads).toBe(0);
  });

  it('the synchronous readers answer "signed out" before anything was loaded', async () => {
    const auth = await freshAuth();
    expect(auth.isAuthenticated()).toBe(false);
    expect(auth.getUserInfo()).toBeNull();
    expect(auth.getTokenParsed()).toBeUndefined();
    expect(auth.getAuthTime()).toBeNull();
    await expect(auth.getToken()).rejects.toThrow(/not authenticated/);
    await expect(auth.refreshToken()).resolves.toBe(false);
    await expect(auth.forceRefreshToken()).resolves.toBe(false);
    expect(h.loads).toBe(0);
  });
});

describe('initKeycloakForNav: anonymous public page', () => {
  it('city page, no hint: no keycloak-js, no instance, no init', async () => {
    const auth = await freshAuth();
    expect(auth.canSkipSessionCheck()).toBe(true);
    await expect(auth.initKeycloakForNav()).resolves.toBeNull();
    expect(h.loads).toBe(0);
    expect(h.instances).toHaveLength(0);
    expect(auth.getAuthStatus()).toBe('pending');
  });

  it('pressing Sign in loads keycloak-js, wires the adapter (init) and then logs in', async () => {
    const auth = await freshAuth();
    await auth.initKeycloakForNav();
    await auth.login('https://app.test/tplan/dashboard.html');
    expect(h.loads).toBe(1);
    expect(h.instances).toHaveLength(1);
    expect(h.instances[0]!.init).toHaveBeenCalledTimes(1);
    expect(h.instances[0]!.login).toHaveBeenCalledTimes(1);
    // init() runs before login(): that is what wires keycloak-js's redirect adapter.
    expect(h.instances[0]!.init.mock.invocationCallOrder[0]!).toBeLessThan(
      h.instances[0]!.login.mock.invocationCallOrder[0]!,
    );
  });

  it('Sign up on a skipped page asks Keycloak first (prompt=none): a live SSO session must not reach the registration form', async () => {
    const auth = await freshAuth();
    await auth.initKeycloakForNav();
    await auth.register('https://app.test/tplan/dashboard.html');
    expect(h.instances[0]!.login).toHaveBeenCalledTimes(1);
    expect(h.instances[0]!.login.mock.calls[0]![0]).toMatchObject({ prompt: 'none' });
    expect(h.instances[0]!.register).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('travelmap.auth.signupPreflight')).not.toBeNull();
  });

  it('Sign up goes straight to the form when the session check did run and found nobody', async () => {
    const auth = await freshAuth();
    await auth.initKeycloak();
    await auth.register('https://app.test/tplan/dashboard.html');
    expect(h.instances[0]!.register).toHaveBeenCalledTimes(1);
  });
});

describe('initKeycloakForNav: the session check still runs', () => {
  it('with a session hint on a public page (unchanged behaviour)', async () => {
    window.localStorage.setItem('travelmap.auth.hint', String(Date.now()));
    const auth = await freshAuth();
    expect(auth.canSkipSessionCheck()).toBe(false);
    await expect(auth.initKeycloakForNav()).resolves.toBe(false);
    expect(h.loads).toBe(1);
    expect(h.instances[0]!.init).toHaveBeenCalledTimes(1);
  });

  it.each(['dashboard.html', 'trip.html', 'trip-edit.html', 'profile.html', 'recover.html'])(
    'on %s, hint or not',
    async (page) => {
      visit(page);
      const auth = await freshAuth();
      expect(auth.canSkipSessionCheck()).toBe(false);
      await auth.initKeycloakForNav();
      expect(h.instances).toHaveLength(1);
      expect(h.instances[0]!.init).toHaveBeenCalledTimes(1);
    },
  );

  it('on the return from a login (code and state in the URL)', async () => {
    visit('index.html', '#state=abc&session_state=s&code=xyz');
    const auth = await freshAuth();
    expect(auth.canSkipSessionCheck()).toBe(false);
    await auth.initKeycloakForNav();
    expect(h.instances[0]!.init).toHaveBeenCalledTimes(1);
  });

  it('on the return from a refused login (error and state in the URL)', async () => {
    visit('index.html', '#state=abc&error=access_denied');
    const auth = await freshAuth();
    expect(auth.canSkipSessionCheck()).toBe(false);
  });

  it.each(['travelmap.auth.logoutPending', 'travelmap.auth.signupPreflight', 'travelmap.auth.recoveryInflight'])(
    'while the %s marker is present',
    async (key) => {
      window.sessionStorage.setItem(key, JSON.stringify({ value: '1', at: Date.now() }));
      const auth = await freshAuth();
      expect(auth.canSkipSessionCheck()).toBe(false);
    },
  );

  it('a stale hint (older than the SSO lifetime) does not count, so the page skips', async () => {
    window.localStorage.setItem('travelmap.auth.hint', String(Date.now() - 11 * 60 * 60 * 1000));
    const auth = await freshAuth();
    expect(auth.canSkipSessionCheck()).toBe(true);
  });

  it('once something else started the check, the navbar shares it', async () => {
    const auth = await freshAuth();
    const first = auth.initKeycloak();
    expect(auth.canSkipSessionCheck()).toBe(false);
    await first;
    await auth.initKeycloakForNav();
    expect(h.instances).toHaveLength(1);
    expect(h.instances[0]!.init).toHaveBeenCalledTimes(1);
  });
});

describe('a failed download of keycloak-js', () => {
  it('is reported as unavailable (never a crash)', async () => {
    vi.resetModules();
    h.loads = 0;
    h.instances.length = 0;
    vi.doMock('keycloak-js', () => {
      throw new Error('Failed to fetch dynamically imported module');
    });
    const failing = await import('@/auth/keycloak');
    await expect(failing.initKeycloak()).rejects.toMatchObject({ reason: 'error' });
    expect(failing.getAuthStatus()).toBe('unavailable');
    vi.doUnmock('keycloak-js');
  });
});
