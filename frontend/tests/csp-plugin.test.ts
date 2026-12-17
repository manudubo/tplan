// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import type { HtmlTagDescriptor } from 'vite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildCsp,
  cspOrigin,
  cspPlugin,
  CspConfigError,
  inlineHandlers,
  inlineScriptHashes,
  inlineScripts,
  scriptHashSource,
  type CspTarget,
} from '../build/cspPlugin';

// P-03: with an API the news cards read /api/public/city-feed, so the public RSS proxies are gone from the policy.
const STATIC_CONNECT = 'https://api.open-meteo.com';
/** Demo-only builds (no API) still read news through the RSS proxies and geocode straight from the browser. */
const STATIC_CONNECT_DEMO = `${STATIC_CONNECT} https://api.allorigins.win https://corsproxy.io https://nominatim.openstreetmap.org`;

function directives(csp: string): Record<string, string> {
  return Object.fromEntries(
    csp.split(';').map((d) => {
      const [name, ...sources] = d.trim().split(/\s+/);
      return [name!, sources.join(' ')];
    }),
  );
}

function runPlugin(env: Record<string, string | undefined>, command: 'build' | 'serve' = 'build', html = '<html></html>') {
  const plugin = cspPlugin() as unknown as {
    configResolved: (c: unknown) => void;
    transformIndexHtml: { handler: (html: string, ctx: { path: string }) => HtmlTagDescriptor[] };
  };
  const warn = vi.fn();
  plugin.configResolved({ command, env, logger: { warn } });
  return { tags: plugin.transformIndexHtml.handler(html, { path: '/x.html' }), warn };
}

describe('buildCsp', () => {
  it('SEC-18: Nominatim is only reachable from the browser in demo-only builds', () => {
    const withApi = directives(buildCsp({ apiUrl: 'https://box.tail1234.ts.net/api', keycloakUrl: 'https://box.tail1234.ts.net/auth', target: 'build' }));
    expect(withApi['connect-src']).not.toContain('nominatim');
    const demo = directives(buildCsp({ apiUrl: '  ', keycloakUrl: '', target: 'build' }));
    expect(demo['connect-src']).toContain('https://nominatim.openstreetmap.org');
  });

  it('P-03: the public RSS proxies are only in a demo-only build; with an API the news go through /api', () => {
    const withApi = directives(buildCsp({ apiUrl: '/api', keycloakUrl: '/auth', target: 'build' }));
    expect(withApi['connect-src']).not.toMatch(/allorigins|corsproxy/);
    const demo = directives(buildCsp({ apiUrl: undefined, keycloakUrl: undefined, target: 'build' }));
    expect(demo['connect-src']).toContain('https://api.allorigins.win');
    expect(demo['connect-src']).toContain('https://corsproxy.io');
  });

  it('single-host mode: API and Keycloak paths on one origin reduce to that origin once', () => {
    const d = directives(buildCsp({ apiUrl: 'https://box.tail1234.ts.net/api', keycloakUrl: 'https://box.tail1234.ts.net/auth', target: 'build' }));
    expect(d['connect-src']).toBe(`'self' https://box.tail1234.ts.net ${STATIC_CONNECT}`);
    expect(d['frame-src']).toBe("'self' https://box.tail1234.ts.net");
  });

  it('produces the exact production policy for https API + Keycloak', () => {
    expect(
      buildCsp({
        apiUrl: 'https://api.example.com/api',
        keycloakUrl: 'https://auth.example.com',
        target: 'build',
      }),
    ).toBe(
      [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https://tile.openstreetmap.org https://upload.wikimedia.org https://commons.wikimedia.org",
        `connect-src 'self' https://api.example.com https://auth.example.com ${STATIC_CONNECT}`,
        "font-src 'self'",
        "frame-src 'self' https://auth.example.com",
        "manifest-src 'self'",
        "worker-src 'self'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; '),
    );
  });

  it('allows the API origin in connect-src (regression: it used to be missing)', () => {
    const d = directives(buildCsp({ apiUrl: 'http://localhost:8787/api', keycloakUrl: 'http://localhost:8080', target: 'build' }));
    expect(d['connect-src']).toBe(`'self' http://localhost:8787 http://localhost:8080 ${STATIC_CONNECT}`);
    expect(d['frame-src']).toBe("'self' http://localhost:8080");
  });

  it('falls back to the same localhost defaults as the runtime when env is unset', () => {
    const d = directives(buildCsp({ apiUrl: undefined, keycloakUrl: undefined, target: 'build' }));
    expect(d['connect-src']).toContain('http://localhost:8787 http://localhost:8080 ');
    expect(d['connect-src']).toContain('https://nominatim.openstreetmap.org');
  });

  it('adds nothing for an empty value (runtime then uses same-origin relative URLs)', () => {
    const d = directives(buildCsp({ apiUrl: '', keycloakUrl: '  ', target: 'build' }));
    expect(d['connect-src']).toBe(`'self' ${STATIC_CONNECT_DEMO}`);
    expect(d['frame-src']).toBe("'self'");
  });

  it('de-duplicates when API and Keycloak share an origin', () => {
    const d = directives(buildCsp({ apiUrl: 'https://x.example.com/api', keycloakUrl: 'https://x.example.com/', target: 'build' }));
    expect(d['connect-src']).toBe(`'self' https://x.example.com ${STATIC_CONNECT}`);
  });

  it('never contains a bare wildcard source, unsafe-eval, or unpkg; blob: only where images are drawn', () => {
    const csp = buildCsp({ apiUrl: 'https://api.example.com', keycloakUrl: 'https://auth.example.com', target: 'build' });
    for (const sources of Object.values(directives(csp))) {
      expect(sources.split(' ')).not.toContain('*');
      expect(sources).not.toMatch(/https?:(\s|$)/);
    }
    expect(csp).not.toContain('unsafe-eval');
    // blob: is allowed for img-src ONLY (trip covers uploaded from a device are shown through a blob: URL the page makes
    // itself, docs/design/ux-redesign-v3/02-cover-image.md). Never for scripts, workers, frames or connections.
    for (const [name, sources] of Object.entries(directives(csp))) {
      if (name === 'img-src') expect(sources.split(' ')).toContain('blob:');
      else expect(sources, name).not.toContain('blob:');
    }
    expect(csp).not.toContain('unpkg.com');
  });
});

describe('cspOrigin', () => {
  const origin = (raw: string | undefined, target: CspTarget = 'build') =>
    cspOrigin('VITE_API_URL', raw, 'http://localhost:8787/api', target);

  it.each([
    ['https://api.example.com/', 'https://api.example.com'],
    ['https://api.example.com/api/', 'https://api.example.com'],
    ['https://api.example.com/v1/api?x=1#frag', 'https://api.example.com'],
    ['https://api.example.com:8443/api', 'https://api.example.com:8443'],
    ['https://API.Example.COM:443/api', 'https://api.example.com'],
    ['  https://api.example.com  ', 'https://api.example.com'],
    ['https://münchen.example/api', 'https://xn--mnchen-3ya.example'],
    ['https://203.0.113.7:8443/api', 'https://203.0.113.7:8443'],
    ['http://localhost:8787/api', 'http://localhost:8787'],
    ['http://127.0.0.1:8787/api', 'http://127.0.0.1:8787'],
    ['http://api.localhost:8787', 'http://api.localhost:8787'],
  ])('reduces %s to %s', (raw, expected) => {
    expect(origin(raw)).toBe(expected);
  });

  it('returns null for empty/whitespace/root-relative values and the fallback origin when unset', () => {
    expect(origin('')).toBeNull();
    expect(origin('   ')).toBeNull();
    expect(origin('/api')).toBeNull();
    expect(origin(undefined)).toBe('http://localhost:8787');
  });

  it.each([
    ['not a url', /not an absolute URL/],
    ['*', /not an absolute URL/],
    ['api.example.com', /not an absolute URL/],
    ['//api.example.com/api', /not an absolute URL/],
    ['ftp://api.example.com', /http or https/],
    ['javascript:alert(1)', /http or https/],
    ['ws://api.example.com', /http or https/],
    ['https://*.example.com', /not a valid CSP host-source/],
    ['https://x.com;script-src', /not a valid CSP host-source/],
    ["https://x'y.com", /not a valid CSP host-source/],
    ['https://x"y.com', /not a valid CSP host-source/],
    ['https://a,b.com', /not a valid CSP host-source/],
    ['http://[::1]:8787/api', /IPv6/],
    ['https://[2001:db8::1]/api', /IPv6/],
  ])('rejects %s instead of emitting a broken or open policy', (raw, message) => {
    expect(() => origin(raw)).toThrow(CspConfigError);
    expect(() => origin(raw)).toThrow(message);
  });

  it('rejects credentials without echoing them', () => {
    expect(() => origin('https://user:s3cret@api.example.com/api')).toThrow(/must not contain credentials/);
    try {
      origin('https://user:s3cret@api.example.com/api');
    } catch (err) {
      expect((err as Error).message).not.toContain('s3cret');
    }
  });

  it('allows plain http to a non-loopback host only under the dev server', () => {
    expect(() => origin('http://api.example.com/api', 'build')).toThrow(/must use https/);
    expect(() => origin('http://192.168.1.20:8787/api', 'build')).toThrow(/must use https/);
    expect(origin('http://192.168.1.20:8787/api', 'serve')).toBe('http://192.168.1.20:8787');
  });
});

describe('cspPlugin', () => {
  it('reads the resolved Vite env and prepends one CSP meta tag', () => {
    const { tags, warn } = runPlugin({
      VITE_API_URL: 'https://api.example.com/api',
      VITE_KEYCLOAK_URL: 'https://auth.example.com',
    });
    expect(warn).not.toHaveBeenCalled();
    expect(tags).toHaveLength(1);
    expect(tags[0]!.tag).toBe('meta');
    expect(tags[0]!.injectTo).toBe('head-prepend');
    expect(tags[0]!.attrs!['http-equiv']).toBe('Content-Security-Policy');
    expect(directives(String(tags[0]!.attrs!['content']))['connect-src']).toContain('https://api.example.com');
  });

  // Review N6: a missing deploy secret used to ship a CSP that allows
  // localhost and blocks the real API, with only a warning in the log.
  it.each([
    ['both unset', {}, /CSP_ALLOW_MISSING_ORIGINS=true/],
    ['both empty (unset GitHub secrets expand to "")', { VITE_API_URL: '', VITE_KEYCLOAK_URL: '' }, /CSP_ALLOW_MISSING_ORIGINS=true/],
    ['API missing', { VITE_KEYCLOAK_URL: 'https://auth.example.com' }, /VITE_API_URL is not set.*Set both/],
    ['Keycloak empty', { VITE_API_URL: 'https://api.example.com/api', VITE_KEYCLOAK_URL: ' ' }, /VITE_KEYCLOAK_URL is not set.*Set both/],
  ])('fails a production build when %s', (_l, env, message) => {
    expect(() => runPlugin(env)).toThrow(CspConfigError);
    expect(() => runPlugin(env)).toThrow(message);
  });

  it('CSP_ALLOW_MISSING_ORIGINS=true allows a demo-only build with neither origin, with a warning', () => {
    const { tags, warn } = runPlugin({ VITE_API_URL: '', VITE_KEYCLOAK_URL: '', CSP_ALLOW_MISSING_ORIGINS: 'true' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/demo-only/);
    expect(tags).toHaveLength(1);
  });

  it('the opt-out is read from process.env too (how CI passes it)', () => {
    vi.stubEnv('CSP_ALLOW_MISSING_ORIGINS', 'true');
    try {
      expect(() => runPlugin({})).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['1', 'yes', 'TRUE', 'false', ''])('opt-out value %j is not accepted (must be exactly "true")', (v) => {
    expect(() => runPlugin({ CSP_ALLOW_MISSING_ORIGINS: v })).toThrow(CspConfigError);
  });

  it('the opt-out never covers a half-configured build (one origin set, one missing)', () => {
    expect(() =>
      runPlugin({ VITE_API_URL: 'https://api.example.com/api', CSP_ALLOW_MISSING_ORIGINS: 'true' }),
    ).toThrow(/only one of/);
  });

  it('a root-relative API URL is an explicit same-origin choice, not "missing"', () => {
    const { warn } = runPlugin({ VITE_API_URL: '/api', VITE_KEYCLOAK_URL: 'https://auth.example.com' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('the dev server never fails for missing env', () => {
    expect(() => runPlugin({}, 'serve')).not.toThrow();
  });

  it('fails the build on a malformed URL rather than emitting a policy', () => {
    expect(() => runPlugin({ VITE_API_URL: 'https://*', VITE_KEYCLOAK_URL: 'https://auth.example.com' })).toThrow(CspConfigError);
  });

  it('accepts a LAN http API under the dev server', () => {
    const { tags } = runPlugin({ VITE_API_URL: 'http://192.168.1.20:8787/api', VITE_KEYCLOAK_URL: 'http://192.168.1.20:8080' }, 'serve');
    expect(String(tags[0]!.attrs!['content'])).toContain("connect-src 'self' http://192.168.1.20:8787 http://192.168.1.20:8080 ");
  });
});

describe('SESS-AUDIT-05: script-src without unsafe-inline', () => {
  const cfg = { apiUrl: 'https://api.example.com/api', keycloakUrl: 'https://auth.example.com', target: 'build' as const };

  it('never allows unsafe-inline for scripts, and puts no frame-ancestors in the meta policy', () => {
    const csp = buildCsp({ ...cfg, scriptHashes: [scriptHashSource('a=1')] });
    expect(directives(csp)['script-src']).toMatch(/^'self' 'sha256-[A-Za-z0-9+/]+=*'$/);
    expect(directives(csp)['script-src']).not.toContain('unsafe');
    expect(csp).not.toContain('frame-ancestors');
  });

  it('hashes exactly the inline executable scripts, not external, JSON or module-src ones', () => {
    const html = `<script src="/a.js"></script><script type="module" src="/b.ts"></script>
      <script type="application/ld+json">{"a":1}</script><script>var x = 1;</script>`;
    expect(inlineScripts(html)).toEqual(['var x = 1;']);
    expect(inlineScriptHashes(html)).toEqual([scriptHashSource('var x = 1;')]);
  });

  it('the plugin emits the page hash in the meta it injects', () => {
    const { tags } = runPlugin(
      { VITE_API_URL: 'https://api.example.com/api', VITE_KEYCLOAK_URL: 'https://auth.example.com' },
      'build',
      '<head><script>var t=1;</script></head>',
    );
    expect(directives(String(tags[0]!.attrs!['content']))['script-src']).toBe(`'self' ${scriptHashSource('var t=1;')}`);
  });

  it('fails the build on an inline event handler (it cannot be hashed)', () => {
    const html = `<link rel="stylesheet" href="x.css" media="print" onload="this.media='all'">`;
    expect(inlineHandlers(html)).toEqual(['onload']);
    expect(() => runPlugin({ VITE_API_URL: '/api', VITE_KEYCLOAK_URL: '/auth' }, 'build', html)).toThrow(/inline event handler/);
  });

  it('does not mistake attribute text or comments for handlers', () => {
    expect(inlineHandlers('<meta content="a onload=b"><!-- <p onclick="x"> --><p data-x=1>onclick=</p>')).toEqual([]);
  });

  // Guard over the real sources: every HTML entry must be coverable by the policy.
  it.each(readdirSync(resolve(__dirname, '..')).filter((f) => f.endsWith('.html')))(
    '%s has no inline event handler and only hashable inline scripts',
    (file) => {
      const html = readFileSync(resolve(__dirname, '..', file), 'utf8');
      expect(inlineHandlers(html)).toEqual([]);
      for (const body of inlineScripts(html)) expect(body).not.toMatch(/\bimport\s|\bexport\s/);
      expect(inlineScripts(html).length).toBeLessThanOrEqual(1);
    },
  );
});
