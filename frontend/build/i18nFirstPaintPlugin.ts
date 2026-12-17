import type { Plugin } from 'vite';
import { ITINERARY } from '../src/data/itinerary';
import { es as esCore } from '../src/i18n/catalog/es/core';
import { es as esDeleted } from '../src/i18n/catalog/es/deleted';
import { es as esEditor } from '../src/i18n/catalog/es/editor';
import { es as esPrivacy } from '../src/i18n/catalog/es/privacy';
import { es as esProfile } from '../src/i18n/catalog/es/profile';
import { es as esSite } from '../src/i18n/catalog/es/site';
import { es as esTrip } from '../src/i18n/catalog/es/trip';

// P-02 (production, 2026-12-17): a city page in Spanish painted in English for a few seconds ("Skip to main content",
// "Filter by day", "6 days", "Sun 8", "Activities") and then switched. The navigation was Spanish from the start.
//
// Root cause. The HTML of every page carries its English text, as the fallback without JavaScript, and the page module
// replaces it (applyI18n in initI18n). Each text area loads its Spanish as a lazy chunk with a top-level await
// (src/i18n/areas/*.ts), so the page module only runs once its whole module graph AND those Spanish chunks are in.
// On kyoto.html the build chains them: the main chunk awaits the Spanish of `site`, then of `failure`, after `core` and
// `mapText` (other chunks), each request starting only when the one before has run. The browser paints the static
// English HTML long before that. The navigation is drawn by its own custom element as soon as the `core` chunk is in,
// which is why it was Spanish earlier than the rest.
//
// The fix has two parts, in one tiny inline script per page (it needs nothing from the network, like the boot guard):
//  1. First paint in the chosen language. When the language resolves to Spanish (the same order as
//     src/i18n/locale.ts: saved choice, token claim, browser languages, English; never when VITE_SPANISH_UI=false), it
//     marks <html data-i18n-pending> and a style hides the translatable text (visibility only: the layout keeps its
//     size, so nothing moves) until initI18n has written the Spanish and removes the mark. If the page module never
//     starts (offline, blocked script), the mark is removed after I18N_PENDING_MAX_MS and the English fallback shows.
//     The tab title too: the build writes each page's Spanish <title> into the script (from the catalog, or for a demo
//     city page "Kyoto – Japón 2026" like applyDemoPageTitle), and the script sets it before the first paint.
//  2. Shorter wait. It adds <link rel="modulepreload"> for the Spanish catalog chunks the page's own module graph will
//     await, so they download in parallel with the page's chunks instead of one after another at the end.
// English pages are untouched: the script returns at once and preloads nothing.

/** The mark on <html> while the static English text waits for its translation (src/i18n/index.ts removes it). */
export const I18N_PENDING_ATTR = 'data-i18n-pending';

/**
 * The longest the text stays hidden when the page module never starts. Same bound as the boot guard's "slow" message
 * (BOOT_GUARD_SLOW_MS): a healthy load reaches the page module well under it on 3G with a 4x slower CPU.
 */
export const I18N_PENDING_MAX_MS = 8000;

/** What the page module rewrites in the page's language: catalog text and the demo's date lines (demoTripDates.ts). */
export const I18N_PENDING_SELECTORS: readonly string[] = ['[data-i18n]', '[data-demo-range]', '[data-demo-card]'];

/** The style that hides the text while the mark is on. */
export function i18nPendingCss(): string {
  return `html[${I18N_PENDING_ATTR}] :is(${I18N_PENDING_SELECTORS.join(',')}){visibility:hidden}`;
}

/** The inline script body (an IIFE, ES5 syntax, no `</script>` and no `<!--` inside). */
export function i18nFirstPaintScript(opts: { spanish?: boolean; preload?: readonly string[]; title?: string | null } = {}): string {
  // `<` is escaped so no page text can close the inline script.
  const cfg = JSON.stringify({ es: opts.spanish ?? true, ms: I18N_PENDING_MAX_MS, p: opts.preload ?? [], t: opts.title ?? '' }).replace(/</g, '\\u003c');
  // Terse on purpose: these bytes ship inside every page. The language is resolved like bootGuardPlugin's L().
  return `(function(){
var C=${cfg},d=document,h=d.documentElement,w=window,n=navigator,a=[],i,b,l='en';
if(!C.es)return;
try{a=[w.localStorage.getItem('travelmap.locale'),w.localStorage.getItem('travelmap.locale.claim')]}catch(e){}
a=a.concat([].slice.call(n.languages||[n.language]));
for(i=0;i<a.length;i++){b=String(a[i]).trim().toLowerCase().split(/[-_]/)[0];if(b=='en'||b=='es'){l=b;break}}
if(l=='en')return;
h.setAttribute('${I18N_PENDING_ATTR}','');
if(C.t)d.title=C.t;
setTimeout(function(){h.removeAttribute('${I18N_PENDING_ATTR}')},C.ms);
for(i=0;i<C.p.length;i++){b=d.createElement('link');b.rel='modulepreload';b.href=C.p[i];b.crossOrigin='';d.head.appendChild(b)}
})();`;
}

/** The Spanish messages that page titles use (the areas of the pages' <title data-i18n> keys and of the city title). */
const SPANISH_TITLES: Readonly<Record<string, unknown>> = { ...esCore, ...esDeleted, ...esEditor, ...esPrivacy, ...esProfile, ...esSite, ...esTrip };

/** The demo trip's name in Spanish, as modules/demoLabels.ts demoTripName() writes it ("Japón 2026"). */
function spanishDemoTripName(): string {
  const first = Object.values(ITINERARY).flatMap((city) => Object.keys(city.days)).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort()[0];
  let country = 'Japan';
  try {
    country = new Intl.DisplayNames(['es-ES'], { type: 'region' }).of('JP') ?? country;
  } catch {
    /* no Intl.DisplayNames: the English name, as in the browser */
  }
  return first ? `${country} ${first.slice(0, 4)}` : country;
}

const decode = (text: string): string => text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();

/**
 * The Spanish <title> of a page, or null when it has none to give: the catalog value of `<title data-i18n="key">`, or
 * for a demo city page (an h1 and a [data-demo-range] line) `demoTrip.pageTitle` with the city and the trip's name, the
 * same text src/modules/demoTripDates.ts applyDemoPageTitle() sets once the page module runs.
 */
export function spanishTitle(html: string): string | null {
  const title = /<title(?:\s+data-i18n="([^"]+)")?\s*>([^<]*)<\/title>/.exec(html);
  if (!title) return null;
  if (title[1]) {
    const value = SPANISH_TITLES[title[1]];
    return typeof value === 'string' && !value.includes('{') ? value : null;
  }
  const city = /<h1>([^<]+)<\/h1>/.exec(html.slice(html.indexOf('city-page')))?.[1];
  const template = SPANISH_TITLES['demoTrip.pageTitle'];
  if (!html.includes('city-page') || !city || !html.includes('data-demo-range') || typeof template !== 'string') return null;
  return template.replace('{city}', decode(city)).replace('{trip}', spanishDemoTripName());
}

/** The parts of a Rollup output chunk this file reads (kept structural so tests can pass plain objects). */
export interface ChunkLike {
  type: 'chunk' | 'asset';
  fileName: string;
  imports?: readonly string[];
  dynamicImports?: readonly string[];
  moduleIds?: readonly string[];
}

/** A Spanish text chunk: a catalog area, or the Spanish of the demo's place names (data/demoText.es.ts). */
const SPANISH_CATALOG = /[\\/]i18n[\\/]catalog[\\/]es[\\/]|[\\/]data[\\/]demoText\.es\.ts$/;

/**
 * The Spanish catalog chunks a page awaits at start-up: the ones imported dynamically by any chunk of the page's static
 * module graph (the text areas do it with a top-level await). Lazy features are not walked, so their catalogs are not
 * preloaded.
 */
export function spanishCatalogChunks(bundle: Readonly<Record<string, ChunkLike>>, entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const out = new Set<string>();
  const walk = (fileName: string): void => {
    if (seen.has(fileName)) return;
    seen.add(fileName);
    const chunk = bundle[fileName];
    if (!chunk || chunk.type !== 'chunk') return;
    for (const dyn of chunk.dynamicImports ?? []) {
      const target = bundle[dyn];
      if (target?.type === 'chunk' && (target.moduleIds ?? []).some((id) => SPANISH_CATALOG.test(id))) out.add(dyn);
    }
    for (const dep of chunk.imports ?? []) walk(dep);
  };
  entries.forEach(walk);
  return [...out].sort();
}

/** The module scripts of a built page, as bundle file names (`/tplan/assets/x.js` to `assets/x.js`). */
export function moduleScriptFiles(html: string, base: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/g)) {
    const src = m[1]!;
    out.push(src.startsWith(base) ? src.slice(base.length) : src.replace(/^\//, ''));
  }
  return out;
}

export function i18nFirstPaintPlugin(): Plugin {
  let spanish = true;
  let base = '/';
  return {
    name: 'i18n-first-paint',
    configResolved(config) {
      // Same switch as src/i18n/locale.ts SPANISH_ENABLED.
      spanish = (config.env as Record<string, string | undefined>)['VITE_SPANISH_UI'] !== 'false';
      base = config.base;
    },
    transformIndexHtml: {
      // Post, so the bundle is known (build) and the page's own script tags are final; listed before cspPlugin (also
      // post) in vite.config.ts, so the CSP hashes this script.
      order: 'post',
      handler(html, ctx) {
        const entries = ctx.bundle ? [...(ctx.chunk ? [ctx.chunk.fileName] : []), ...moduleScriptFiles(html, base)] : [];
        const preload = spanish && ctx.bundle ? spanishCatalogChunks(ctx.bundle as Record<string, ChunkLike>, entries).map((f) => `${base}${f}`) : [];
        return [
          { tag: 'style', children: i18nPendingCss(), injectTo: 'head-prepend' },
          { tag: 'script', children: i18nFirstPaintScript({ spanish, preload, title: spanish ? spanishTitle(html) : null }), injectTo: 'head-prepend' },
        ];
      },
    },
  };
}
