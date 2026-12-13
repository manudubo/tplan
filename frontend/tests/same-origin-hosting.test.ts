// HOST-FE-01: the frontend served from the same origin as the API (/api) and Keycloak (/auth),
// docs/design/FRONTEND-SAME-ORIGIN.md. Build-time base path, root-relative VITE_API_URL /
// VITE_KEYCLOAK_URL, the service worker staying out of the backend paths, and the CSP.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import vm from 'vm';
import { resolveBase, BasePathError, DEFAULT_BASE } from '../build/basePath';
import { resolveConfigUrl } from '@/config/configUrl';
import { buildCsp } from '../build/cspPlugin';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('resolveBase (Vite base)', () => {
  it('defaults to the GitHub Pages path, so nothing changes until the owner opts in', () => {
    expect(DEFAULT_BASE).toBe('/tplan/');
    expect(resolveBase({})).toBe('/tplan/');
    expect(resolveBase({ VITE_BASE: '', FRONTEND_BASE_PATH: '  ' })).toBe('/tplan/');
  });

  it.each([
    ['/', '/'],
    ['/tplan/', '/tplan/'],
    ['/tplan', '/tplan/'],
    ['app/v1', '/app/v1/'],
    [' / ', '/'],
  ])('normalises %j to %j', (raw, out) => {
    expect(resolveBase({ VITE_BASE: raw })).toBe(out);
    expect(resolveBase({ FRONTEND_BASE_PATH: raw })).toBe(out);
  });

  it('VITE_BASE wins over FRONTEND_BASE_PATH', () => {
    expect(resolveBase({ VITE_BASE: '/', FRONTEND_BASE_PATH: '/other/' })).toBe('/');
  });

  it.each(['https://evil.example/', '//evil.example/', '/a b/', '/a?x=1/', '/../x/', '/./', '/a/../b/', '/a\\b/'])(
    'rejects %j',
    (raw) => {
      expect(() => resolveBase({ VITE_BASE: raw })).toThrow(BasePathError);
    },
  );

  it('the config file uses it', () => {
    expect(readFileSync(resolve(__dirname, '../vite.config.ts'), 'utf8')).toContain('base: resolveBase(process.env)');
  });
});

describe('resolveConfigUrl', () => {
  const origin = 'https://box.tail1234.ts.net';
  it.each([
    ['/api', 'https://box.tail1234.ts.net/api'],
    ['/auth/', 'https://box.tail1234.ts.net/auth/'],
    [' /api ', 'https://box.tail1234.ts.net/api'],
    ['https://api.example.com/api', 'https://api.example.com/api'],
    ['http://localhost:8787/api', 'http://localhost:8787/api'],
    // Scheme-relative is not same-origin: left alone (the CSP plugin refuses it at build time).
    ['//evil.example/api', '//evil.example/api'],
    ['', ''],
  ])('%j -> %j', (raw, out) => {
    expect(resolveConfigUrl(raw, origin)).toBe(out);
  });

  it('uses the page origin by default', () => {
    expect(resolveConfigUrl('/api')).toBe(`${window.location.origin}/api`);
  });
});

describe('root-relative VITE_API_URL / VITE_KEYCLOAK_URL at run time', () => {
  it('keycloakBaseUrl resolves "/auth" against the origin and drops trailing slashes', async () => {
    const { keycloakBaseUrl } = await import('@/auth/keycloak');
    expect(keycloakBaseUrl('/auth')).toBe(`${window.location.origin}/auth`);
    expect(keycloakBaseUrl('/auth//')).toBe(`${window.location.origin}/auth`);
    expect(keycloakBaseUrl('https://box.tail1234.ts.net/auth/')).toBe('https://box.tail1234.ts.net/auth');
    expect(keycloakBaseUrl(undefined)).toBe('http://localhost:8080');
  });

  it('the module-level Keycloak URL is absolute for keycloak-js', async () => {
    vi.stubEnv('VITE_KEYCLOAK_URL', '/auth');
    const mod = await import('@/auth/keycloak');
    expect(mod.KEYCLOAK_URL).toBe(`${window.location.origin}/auth`);
  });

  it('apiUrl() is absolute for a root-relative VITE_API_URL', async () => {
    vi.stubEnv('VITE_API_URL', '/api');
    const { apiUrl } = await import('@/api/client');
    expect(apiUrl('/trips')).toBe(`${window.location.origin}/api/trips`);
  });

  it('an absolute VITE_API_URL is untouched (GitHub Pages deployment)', async () => {
    vi.stubEnv('VITE_API_URL', 'https://box.tail1234.ts.net/api');
    const { apiUrl } = await import('@/api/client');
    expect(apiUrl('/trips')).toBe('https://box.tail1234.ts.net/api/trips');
  });
});

describe('base "/": the API and Keycloak are not app pages', () => {
  it('a login return target under /api or /auth is not remembered or followed', async () => {
    const { loginRedirectUri, RETURN_TO_KEY } = await import('@/auth/keycloak');
    for (const path of ['/api/trips', '/auth/realms/japan-trip/account', '/auth']) {
      window.sessionStorage.clear();
      expect(loginRedirectUri(`${window.location.origin}${path}`)).toBe(`${window.location.origin}/dashboard.html`);
      expect(window.sessionStorage.getItem(RETURN_TO_KEY)).toBeNull();
    }
  });

  it('an app page whose name only starts like them still is one', async () => {
    const { loginRedirectUri, RETURN_TO_KEY } = await import('@/auth/keycloak');
    window.sessionStorage.clear();
    loginRedirectUri(`${window.location.origin}/authors.html?x=1`);
    expect(window.sessionStorage.getItem(RETURN_TO_KEY)).toContain('/authors.html?x=1');
  });
});

describe('CSP for same-origin hosting', () => {
  const connectSrc = (csp: string) => csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('connect-src ')) ?? '';
  const frameSrc = (csp: string) => csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('frame-src ')) ?? '';

  it("'self' covers the API and Keycloak: no origin of ours is listed, only the third parties", () => {
    const csp = buildCsp({ apiUrl: '/api', keycloakUrl: '/auth', target: 'build' });
    expect(connectSrc(csp)).toBe(
      "connect-src 'self' https://api.allorigins.win https://corsproxy.io https://api.open-meteo.com",
    );
    expect(frameSrc(csp)).toBe("frame-src 'self'");
    // An API is configured, so the direct Nominatim fallback of demo-only builds stays out.
    expect(csp).not.toContain('nominatim');
    expect(csp).not.toContain('localhost');
  });
});

describe('service worker and the same-origin backend', () => {
  const SRC = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8').replace(/__BUILD_VERSION__/g, 'v1');
  const ORIGIN = 'https://box.tail1234.ts.net';

  function loadSw() {
    const listeners: Record<string, (e: unknown) => void> = {};
    const puts: string[] = [];
    const cache = { put: async (k: unknown) => void puts.push(String(typeof k === 'string' ? k : (k as { url: string }).url)) };
    vm.runInNewContext(SRC, {
      self: {
        addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn),
        skipWaiting() {},
        clients: { claim() {} },
        location: { href: `${ORIGIN}/sw.js` },
      },
      caches: { open: async () => cache, match: async () => undefined, keys: async () => [], delete: async () => true },
      fetch: vi.fn(async () => ({ ok: true, type: 'basic', clone: () => ({}) })),
      console,
      URL,
      Promise,
    });
    return async (url: string, mode: 'navigate' | 'cors' = 'cors') => {
      const respondWith = vi.fn();
      listeners['fetch']!({ request: { url, method: 'GET', mode, headers: new Headers() }, respondWith });
      await Promise.all(respondWith.mock.calls.map((c) => c[0]));
      await new Promise((r) => setTimeout(r, 0));
      return { handled: respondWith.mock.calls.length === 1, puts };
    };
  }

  it.each([
    ['a Keycloak login page (navigation)', `${ORIGIN}/auth/realms/japan-trip/protocol/openid-connect/auth?client_id=x`, 'navigate'],
    ['the check-sso iframe document', `${ORIGIN}/auth/realms/japan-trip/protocol/openid-connect/login-status-iframe.html`, 'navigate'],
    ['a Keycloak resource', `${ORIGIN}/auth/resources/abc/login/japan-trip/css/login.css`, 'cors'],
    ['the realm certs', `${ORIGIN}/auth/realms/japan-trip/protocol/openid-connect/certs`, 'cors'],
    ['an anonymous API read (public trip)', `${ORIGIN}/api/public/trips/abc`, 'cors'],
    ['the API root', `${ORIGIN}/api`, 'cors'],
  ] as const)('never intercepts or caches %s', async (_name, url, mode) => {
    const dispatch = loadSw();
    const { handled, puts } = await dispatch(url, mode);
    expect(handled).toBe(false);
    expect(puts).toEqual([]);
  });

  it('still serves app pages and hashed assets, including names that only start like /api or /auth', async () => {
    const dispatch = loadSw();
    expect((await dispatch(`${ORIGIN}/assets/app-abc.js`)).handled).toBe(true);
    expect((await dispatch(`${ORIGIN}/dashboard.html`, 'navigate')).handled).toBe(true);
    expect((await dispatch(`${ORIGIN}/authors.html`, 'navigate')).handled).toBe(true);
    expect((await dispatch(`${ORIGIN}/api-docs.html`, 'navigate')).handled).toBe(true);
  });

  it('a different origin with an /api path is not ours to exempt (third parties keep their old rules)', async () => {
    const dispatch = loadSw();
    expect((await dispatch('https://elsewhere.example/api/x')).handled).toBe(true);
  });
});
