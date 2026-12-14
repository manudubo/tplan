import type { Plugin } from 'vite';

/**
 * Cross-document View Transitions: wait for the map element before the first render (audit 2026-12-12, REF-09).
 *
 * The pages cross-fade on navigation and give `#map` its own snapshot (`site-map`, src/styles/core.css). If the new
 * page renders before the parser has reached `#map`, the transition starts without it. `<link rel="expect"
 * href="#map" blocking="render">` holds the first render until the element is in the DOM (presence only: tiles
 * and Leaflet still load later). Browsers without `rel=expect` ignore the tag.
 *
 * It is behind a build flag, off by default, because render blocking can delay the first paint of every load,
 * not only transitions, and the impact has to be measured (LCP) before it ships: VITE_VT_EXPECT_MAP=true|1|on|yes.
 * Only a static tag is added (no script, no fetch), so the CSP built by cspPlugin.ts is untouched.
 * Card: docs/design/innovacion/view-transitions.md.
 */

export const EXPECT_MAP_TAG = '<link rel="expect" href="#map" blocking="render">';

/** On only for an explicit true/1/on/yes; unset or anything else is off. */
export function isExpectMapEnabled(flag: string | undefined): boolean {
  return ['true', '1', 'on', 'yes'].includes((flag ?? '').trim().toLowerCase());
}

const HAS_MAP_RE = /<[a-z][^>]*\bid\s*=\s*["']map["']/i;

/** Add the tag at the end of `<head>` of a page that has an element with id="map" (idempotent). */
export function injectExpectMap(html: string): string {
  if (!HAS_MAP_RE.test(html) || html.includes('rel="expect"')) return html;
  return html.replace(/<\/head>/i, `  ${EXPECT_MAP_TAG}\n</head>`);
}

export function viewTransitionExpectPlugin(): Plugin {
  let enabled = false;
  return {
    name: 'view-transition-expect',
    apply: 'build',
    configResolved(config) {
      enabled = isExpectMapEnabled((config.env as Record<string, string | undefined>)['VITE_VT_EXPECT_MAP']);
    },
    transformIndexHtml(html) {
      return enabled ? injectExpectMap(html) : html;
    },
  };
}
