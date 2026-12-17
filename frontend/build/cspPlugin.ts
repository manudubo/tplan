import { createHash } from 'node:crypto';
import type { Plugin } from 'vite';
import { aiProviderCspSources } from '../src/data/aiProviders';
import { coverLinkCspSources } from '../src/data/coverHosts';
import { resolveTileProvider, tileCspSources, vectorTileCspSources, type TileProvider } from '../src/data/tiles';
import { speculationRuleBodies } from './speculationRules';

// SEC-04: Content-Security-Policy injected as a <meta> into every HTML entry.
//
// The API and Keycloak origins are build-time configuration (VITE_API_URL,
// VITE_KEYCLOAK_URL), so the policy is derived from the same resolved env that
// Vite bakes into `import.meta.env`. Before this, only Keycloak (read from
// process.env, ignoring .env files) was allowed and every API fetch was blocked
// by connect-src in any browser that enforced the policy.
//
// Every env-derived source is validated and reduced to a bare origin. Anything
// that is not a plain http(s) origin with a DNS/IPv4 host fails the build rather
// than producing a broken or wildcard (`*`) policy.

/** Runtime fallbacks; must match src/api/client.ts and src/auth/keycloak.ts. */
export const DEFAULT_API_URL = 'http://localhost:8787/api';
export const DEFAULT_KEYCLOAK_URL = 'http://localhost:8080';

/** Third-party origins the app itself fetches (see src/modules/*). */
const CONNECT_SRC_STATIC = [
  'https://api.open-meteo.com', // widgets.ts weather
];

/**
 * P-03: the public CORS proxies the demo city pages' News and Events cards used. With a backend those cards read
 * GET /api/public/city-feed (widgets.ts feedSource), so the proxies are allowed only in a demo-only build, like
 * Nominatim below: a relay any script could post to has no place in the policy of a build that does not use it.
 */
export const RSS_PROXY_ORIGINS = [
  'https://api.allorigins.win', // widgets.ts news RSS proxy (demo-only build)
  'https://corsproxy.io', // widgets.ts news RSS proxy fallback (demo-only build; answers localhost only)
];

/**
 * Direct browser geocoding is only used by demo-only builds (no VITE_API_URL);
 * with a backend the editor goes through /api/geocode (SEC-18), so Nominatim
 * is not allowed in connect-src at all.
 */
export const NOMINATIM_ORIGIN = 'https://nominatim.openstreetmap.org';

export function apiConfigured(apiUrl: string | undefined): boolean {
  return apiUrl !== undefined && apiUrl.trim() !== '';
}

/** Tile provider the build selected (VITE_TILE_PROVIDER / VITE_TILE_URL); throws TileConfigError on a bad value. */
export function tileProviderFromEnv(env: Record<string, string | undefined>): TileProvider {
  return resolveTileProvider(env['VITE_TILE_PROVIDER'], env['VITE_TILE_URL']);
}

/** img-src: the static part is built per policy so the tile hosts keep their place (tests pin the exact string). */
const imgSrcStatic = (tiles: readonly string[]): string[] => [
  // data: carries Leaflet's control/marker images, which Vite inlines from leaflet.css.
  'data:',
  // Trip covers uploaded from a device: the page fetches the picture with its sign-in token and shows a blob: URL it
  // made itself (modules/tripCover.ts). A blob: URL can only be created by script of this origin, so it opens no new
  // host to an image beacon; the covers themselves never come from a third-party address.
  'blob:',
  // Map tiles (src/data/tiles.ts is the single source, so the policy follows the provider).
  ...tiles,
  // Wikipedia thumbnails and Wikidata/Commons photos in the city view (the backend only passes
  // https URLs on these two hosts; Commons' FilePath answers with a redirect to the upload host). The same two
  // hosts are the only ones a cover LINK can load from (src/data/coverHosts.ts, which the editor's hint also reads).
  ...coverLinkCspSources(),
];

/**
 * AI-BYOK-01: the "Plan with AI" dialog calls the provider straight from the browser with the user's own
 * key, so the page that hosts it needs those exact hosts in connect-src (src/data/aiProviders.ts is the
 * single list; no wildcard). Only that page gets them: every other page keeps the narrower policy.
 *
 * Cost of the widening, stated: a script that managed to run on that page could send data to these hosts
 * (with a key of its own). A build with a backend no longer allows the public RSS proxies (RSS_PROXY_ORIGINS, P-03).
 */
export const AI_PAGES: readonly string[] = ['dashboard.html'];

export function pageAllowsAiProviders(page: string | undefined): boolean {
  if (!page) return false;
  const name = page.split(/[\\/]/).pop()?.split('?')[0] ?? '';
  return AI_PAGES.includes(name);
}

export type CspTarget = 'serve' | 'build';

export interface CspInput {
  /** Raw VITE_API_URL (undefined = unset, falls back like the runtime does). */
  apiUrl: string | undefined;
  /** Raw VITE_KEYCLOAK_URL. */
  keycloakUrl: string | undefined;
  /** `serve` (vite dev) tolerates plain http to any host; `build` only to loopback. */
  target: CspTarget;
  /** `'sha256-...'` sources for the inline scripts a page legitimately carries (see inlineScriptHashes). */
  scriptHashes?: readonly string[];
  /** Add the AI provider hosts to connect-src (only the page that hosts the AI dialog). */
  aiProviders?: boolean;
  /**
   * V4-09: the build was made with VITE_MAP_VECTOR=1, so the MapLibre vector basemap (OpenFreeMap) may run:
   * its host joins connect-src. Off (the default) the policy is byte-identical to before.
   */
  vectorMap?: boolean;
  /** The tile provider the build selected; default is the OSM one (src/data/tiles.ts is the single source). */
  tileProvider?: TileProvider;
}

export class CspConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CspConfigError';
  }
}

// One DNS label: letters/digits/hyphen, no leading/trailing hyphen. IPv4 literals
// match too. Deliberately excludes `*`, `;`, `,`, quotes and `[` — WHATWG URL
// accepts several of those in a host, and any of them would widen or corrupt
// the policy.
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Reduce a configured URL to a CSP host-source (scheme://host[:port]).
 * Returns null when the value is empty or a root-relative path: the runtime then
 * uses same-origin URLs, which 'self' already covers.
 */
export function cspOrigin(name: string, raw: string | undefined, fallback: string, target: CspTarget): string | null {
  const value = raw === undefined ? fallback : raw.trim();
  // A root-relative path ("/api") is fetched same-origin; "//host" is not, so it
  // falls through to the absolute-URL check and is rejected.
  if (value === '' || (value.startsWith('/') && !value.startsWith('//'))) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CspConfigError(`${name}="${value}" is not an absolute URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CspConfigError(`${name}="${value}" must use http or https`);
  }
  if (url.username || url.password) {
    // The value is also baked into the JS bundle: credentials here would ship to every visitor.
    throw new CspConfigError(`${name} must not contain credentials`);
  }
  if (url.hostname.startsWith('[')) {
    // CSP host-source grammar has no IPv6 literal form; browsers drop such a source.
    throw new CspConfigError(`${name}="${value}": IPv6 literal hosts cannot be expressed in CSP, use a hostname`);
  }
  if (!HOST_RE.test(url.hostname)) {
    throw new CspConfigError(`${name}="${value}" has a host that is not a valid CSP host-source`);
  }
  if (target === 'build' && url.protocol === 'http:' && !isLoopback(url.hostname)) {
    throw new CspConfigError(`${name}="${value}" must use https in a production build (http is only allowed for localhost)`);
  }
  return url.origin;
}

function unique(values: Array<string | null>): string[] {
  return [...new Set(values.filter((v): v is string => v !== null))];
}

export function buildCsp({ apiUrl, keycloakUrl, target, scriptHashes = [], aiProviders = false, vectorMap = false, tileProvider }: CspInput): string {
  const api = cspOrigin('VITE_API_URL', apiUrl, DEFAULT_API_URL, target);
  const keycloak = cspOrigin('VITE_KEYCLOAK_URL', keycloakUrl, DEFAULT_KEYCLOAK_URL, target);

  return [
    "default-src 'none'",
    // SESS-AUDIT-05: no 'unsafe-inline'. The only inline script (the blocking theme/font bootstrap that
    // prevents a flash) is allowed by SHA-256, computed per page at build time; everything else is a
    // bundled module. A script injected into the DOM has no matching hash and is blocked.
    `script-src ${["'self'", ...scriptHashes].join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${unique(["'self'", ...imgSrcStatic(tileCspSources(tileProvider ?? resolveTileProvider(undefined)))]).join(' ')}`,
    `connect-src ${unique(["'self'", api, keycloak, ...CONNECT_SRC_STATIC, ...(aiProviders ? aiProviderCspSources() : []), ...(vectorMap ? vectorTileCspSources() : []), ...(apiConfigured(apiUrl) ? [] : [...RSS_PROXY_ORIGINS, NOMINATIM_ORIGIN])]).join(' ')}`,
    "font-src 'self'",
    // 'self' = silent-check-sso.html; Keycloak = its 3p-cookies check iframe.
    `frame-src ${unique(["'self'", keycloak]).join(' ')}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    // No <base> may re-point relative URLs, and forms may only submit to this
    // origin: sanitised user notes can still contain a <form> (review N6).
    "base-uri 'self'",
    "form-action 'self'",
    // frame-ancestors is deliberately absent: browsers ignore it in a <meta> policy and GitHub Pages
    // cannot send headers. Known limitation: clickjacking protection needs a real
    // Content-Security-Policy / X-Frame-Options header, i.e. a CDN or proxy in front of Pages.
    // Mitigation today: these pages keep tokens in memory only (nothing to read from storage).
  ].join('; ');
}

const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const JS_TYPE_RE = /^(?:|module|text\/javascript|application\/javascript)$/i;
// An event-handler attribute (onload=, onclick=, ...) inside any start tag. Quoted values are skipped so
// text such as `content="a onload=b"` does not match.
const HANDLER_RE = /<[a-z][^>]*?\s(on[a-z]+)\s*=/gi;

function stripQuoted(html: string): string {
  return html.replace(/"[^"]*"|'[^']*'/g, (m) => m.replace(/[=<>]/g, ' '));
}

/** Executable inline `<script>` bodies of a page (external, JSON and other data blocks excluded). */
export function inlineScripts(html: string): string[] {
  const found: string[] = [];
  for (const m of html.matchAll(SCRIPT_RE)) {
    const attrs = m[1] ?? '';
    if (/\ssrc\s*=/i.test(` ${attrs}`)) continue;
    const type = /\stype\s*=\s*["']?([^"'\s>]*)/i.exec(` ${attrs}`)?.[1] ?? '';
    if (!JS_TYPE_RE.test(type)) continue;
    found.push(m[2] ?? '');
  }
  return found;
}

/** CSP hash source for one inline script body, exactly as the browser hashes it. */
export function scriptHashSource(body: string): string {
  return `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;
}

/** Inline event-handler attributes (onload="..."): CSP script-src cannot hash these without 'unsafe-hashes'. */
export function inlineHandlers(html: string): string[] {
  const markup = stripQuoted(html.replace(SCRIPT_RE, '<script></script>').replace(/<!--[\s\S]*?-->/g, ''));
  return [...markup.matchAll(HANDLER_RE)].map((m) => m[1]!.toLowerCase());
}

/**
 * Hash sources for a page's inline scripts. Throws when the page has an inline event handler: the policy
 * would block it, so it must become an addEventListener in a bundled module instead.
 */
export function inlineScriptHashes(html: string, page = 'page'): string[] {
  const handlers = inlineHandlers(html);
  if (handlers.length > 0) {
    throw new CspConfigError(
      `${page} has inline event handler attribute(s) (${[...new Set(handlers)].join(', ')}); ` +
        'script-src has no unsafe-inline, so move them into a bundled module.',
    );
  }
  // The text of a speculation-rules block (build/speculationRules.ts) is created into a
  // <script type="speculationrules"> at run time; script-src matches that inline script by hash.
  return [...new Set([...inlineScripts(html), ...speculationRuleBodies(html)].map(scriptHashSource))];
}

/** Opt-out for a deliberately backend-less (demo-only) production build. */
export const ALLOW_MISSING_ENV = 'CSP_ALLOW_MISSING_ORIGINS';

/**
 * Review N6: a production build without VITE_API_URL / VITE_KEYCLOAK_URL used
 * to warn and ship a CSP that allows localhost and blocks the real API. Unset
 * GitHub secrets expand to "", so empty counts as missing too. A root-relative
 * URL ("/api") is an explicit same-origin choice and is fine.
 *
 * Missing both is allowed only with CSP_ALLOW_MISSING_ORIGINS=true (exactly),
 * from the Vite env or process.env: the demo-only GitHub Pages deploy. Missing
 * one of the two is always a misconfiguration.
 */
export function checkProductionOrigins(
  env: Record<string, string | undefined>,
  warn: (msg: string) => void,
): void {
  const names = ['VITE_API_URL', 'VITE_KEYCLOAK_URL'] as const;
  const missing = names.filter((n) => !env[n]?.trim());
  if (missing.length === 0) return;

  const optOut = (env[ALLOW_MISSING_ENV] ?? process.env[ALLOW_MISSING_ENV]) === 'true';
  if (missing.length === 1) {
    throw new CspConfigError(
      `${missing[0]} is not set but ${names.find((n) => !missing.includes(n))} is: only one of the two origins ` +
        `is configured, so the CSP would block the other in production. Set both.`,
    );
  }
  if (!optOut) {
    throw new CspConfigError(
      'VITE_API_URL and VITE_KEYCLOAK_URL are not set for a production build, so the CSP would only allow ' +
        `localhost. Set them, or set ${ALLOW_MISSING_ENV}=true for a deliberately demo-only build.`,
    );
  }
  warn(
    `[csp-meta] demo-only build (${ALLOW_MISSING_ENV}=true): VITE_API_URL and VITE_KEYCLOAK_URL are not set; ` +
      'the CSP uses the localhost defaults.',
  );
}

const CSP_META_RE = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/i;

/**
 * Vite 8 serialises the attributes of an injected tag with `'` as `&#39;`. A browser reads both the same
 * way, but the policy is full of quoted sources ('self', 'sha256-...'), and everything that reads the built
 * HTML as text (the e2e CSP spec, a grep in a deploy check) saw plain quotes before. Writing them back keeps
 * the emitted page identical to what Vite 5 produced.
 */
export function restoreCspQuotes(html: string): string {
  return html.replace(CSP_META_RE, (_m, open: string, value: string, close: string) => `${open}${value.replace(/&#39;/g, "'")}${close}`);
}

export function cspPlugin(): Plugin {
  let env: Record<string, string | undefined> = {};
  let target: CspTarget = 'build';
  return {
    name: 'csp-meta',
    configResolved(config) {
      // config.env is exactly what import.meta.env exposes to the bundle
      // (.env files + process.env), so the policy cannot drift from the code.
      env = config.env as Record<string, string | undefined>;
      target = config.command === 'build' ? 'build' : 'serve';
      if (target === 'build') checkProductionOrigins(env, config.logger.warn.bind(config.logger));
      // Fail early on a misconfigured origin, whatever the pages contain.
      buildCsp({ apiUrl: env['VITE_API_URL'], keycloakUrl: env['VITE_KEYCLOAK_URL'], target, tileProvider: tileProviderFromEnv(env) });
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const item of Object.values(bundle)) {
          if (item.type === 'asset' && item.fileName.endsWith('.html') && typeof item.source === 'string') {
            item.source = restoreCspQuotes(item.source);
          }
        }
      },
    },
    transformIndexHtml: {
      // Post: the hashes must be taken from the final HTML, after Vite has bundled/rewritten the entry.
      order: 'post',
      handler(html, ctx) {
        const csp = buildCsp({
          apiUrl: env['VITE_API_URL'],
          keycloakUrl: env['VITE_KEYCLOAK_URL'],
          target,
          scriptHashes: inlineScriptHashes(html, ctx.filename ?? ctx.path),
          aiProviders: pageAllowsAiProviders(ctx.filename ?? ctx.path),
          vectorMap: env['VITE_MAP_VECTOR'] === '1',
          tileProvider: tileProviderFromEnv(env),
        });
        return [
          {
            tag: 'meta',
            attrs: { 'http-equiv': 'Content-Security-Policy', content: csp },
            // First in <head> so it governs every inline script and stylesheet after it.
            injectTo: 'head-prepend',
          },
        ];
      },
    },
  };
}
