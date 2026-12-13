import type { Plugin } from 'vite';

/**
 * Speculation Rules (Build and delivery, package Q): a moderate, prefetch-only hint on the public pages.
 *
 * What it does: when the visitor hovers or presses a link to another PUBLIC page (the landing page or a
 * city page), Chromium prefetches that page's HTML, so the next navigation starts from a warm cache. Its
 * scripts and styles are already cached or tiny (the pages share chunks), so the cost is one small HTML
 * document.
 *
 * What it must never do, and how that is held:
 *  - no `prerender`: a prerendered page would run its script (Leaflet, OpenStreetMap tiles, the Keycloak
 *    silent check) in the background. Only the `prefetch` action is emitted, and a test asserts it;
 *  - only these pages are targets (SPECULATION_PAGES): never /api, /auth, login, the dashboard, a trip, the
 *    profile or any signed-in page. The allow-list is positive (a pathname pattern of the nine page names)
 *    and an explicit `not` clause repeats the /api and /auth exclusion as a belt and braces;
 *  - same origin only: the pattern gives a pathname and no host, so the browser inherits the document's own
 *    scheme, host and port (URLPattern constructor with a base URL);
 *  - `eagerness: moderate` (on hover for 200 ms, or on pointer down), never `eager`/`immediate`;
 *  - nothing when the visitor asked to save data (`navigator.connection.saveData`) or the browser has no
 *    Speculation Rules support (`HTMLScriptElement.supports`), and the service worker is not involved.
 *
 * Delivery: the rules are a JSON data block plus a tiny inline loader that creates the
 * `<script type="speculationrules">` only when the guards pass. The page CSP has no `unsafe-inline`, so the
 * loader is hashed like every other inline script (cspPlugin) and so is the rules text
 * (speculationRuleHashes), which is what the browser matches an inline speculation-rules script against.
 * GitHub Pages cannot send the `Speculation-Rules` header, so an inline block works on both hosts.
 */

/** The public pages worth prefetching: the landing page and the city pages (same list as the SW precache). */
export const SPECULATION_PAGES = ['index', 'tokyo', 'nagoya', 'takayama', 'kyoto', 'osaka', 'naoshima', 'hakone', 'tokyo2'] as const;

/** Paths a rule must never reach, whatever else matches. */
export const SPECULATION_EXCLUDED_PATHS = ['/api/*', '/auth/*'] as const;

export const RULES_ELEMENT_ID = 'speculation-rules';
/** Attribute that marks the data block, so cspPlugin can find the text to hash. */
export const RULES_MARKER = 'data-speculationrules';

export interface SpeculationRules {
  prefetch: Array<{
    where: { and: Array<Record<string, unknown>> };
    eagerness: 'moderate';
  }>;
}

/** The rules for a site served under `base` (`/tplan/` or `/`). */
export function speculationRules(base: string): SpeculationRules {
  const root = base.endsWith('/') ? base : `${base}/`;
  return {
    prefetch: [
      {
        where: {
          and: [
            { href_matches: { pathname: `${root}(${SPECULATION_PAGES.join('|')}).html` } },
            ...SPECULATION_EXCLUDED_PATHS.map((p) => ({ not: { href_matches: { pathname: p } } })),
            { not: { selector_matches: '[rel~=nofollow]' } },
          ],
        },
        eagerness: 'moderate',
      },
    ],
  };
}

/** The exact text of the rules block: compact JSON (no newline), so the hash is the same in source and DOM. */
export function speculationRulesJson(base: string): string {
  return JSON.stringify(speculationRules(base));
}

/** The loader: creates the rules element unless data saving is on or the browser lacks support. */
export const LOADER = `(function(){var c=navigator.connection;if(c&&c.saveData)return;if(!window.HTMLScriptElement||!HTMLScriptElement.supports||!HTMLScriptElement.supports("speculationrules"))return;var d=document.getElementById("${RULES_ELEMENT_ID}");if(!d)return;var s=document.createElement("script");s.type="speculationrules";s.textContent=d.textContent;document.head.appendChild(s)})();`;

/** Page file names (`tokyo.html`) that carry the rules; every other page, authenticated ones included, does not. */
export function isSpeculationPage(file: string): boolean {
  const name = file.split(/[\\/]/).pop() ?? '';
  return (SPECULATION_PAGES as readonly string[]).includes(name.replace(/\.html$/, '')) && name.endsWith('.html');
}

/** Insert the rules block and the loader at the end of `<head>` (idempotent). */
export function injectSpeculationRules(html: string, base: string): string {
  if (html.includes(`id="${RULES_ELEMENT_ID}"`)) return html;
  const block = `<script type="application/json" id="${RULES_ELEMENT_ID}" ${RULES_MARKER}>${speculationRulesJson(base)}</script>\n  <script>${LOADER}</script>\n`;
  return html.replace(/<\/head>/i, `  ${block}</head>`);
}

const RULES_BLOCK_RE = new RegExp(`<script\\b[^>]*\\b${RULES_MARKER}\\b[^>]*>([\\s\\S]*?)</script\\s*>`, 'gi');

/** Bodies of the speculation-rules data blocks of a page, for the CSP hash (cspPlugin). */
export function speculationRuleBodies(html: string): string[] {
  return [...html.matchAll(RULES_BLOCK_RE)].map((m) => m[1] ?? '');
}

export function speculationRulesPlugin(): Plugin {
  let base = '/';
  return {
    name: 'speculation-rules',
    apply: 'build',
    configResolved(config) {
      base = config.base || '/';
    },
    transformIndexHtml: {
      // Before the CSP plugin (order 'post'), which hashes the loader and the rules text from the final HTML.
      handler(html, ctx) {
        return isSpeculationPage(ctx.filename ?? ctx.path ?? '') ? injectSpeculationRules(html, base) : html;
      },
    },
  };
}
