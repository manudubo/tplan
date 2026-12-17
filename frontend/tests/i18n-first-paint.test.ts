import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  I18N_PENDING_ATTR,
  I18N_PENDING_MAX_MS,
  I18N_PENDING_SELECTORS,
  i18nFirstPaintPlugin,
  i18nFirstPaintScript,
  i18nPendingCss,
  moduleScriptFiles,
  spanishCatalogChunks,
  spanishTitle,
  type ChunkLike,
} from '../build/i18nFirstPaintPlugin';
import { BOOT_GUARD_SLOW_MS } from '../build/bootGuardPlugin';
import { I18N_PENDING_ATTR as RUNTIME_ATTR, initI18n, isMessageKey, t } from '@/i18n';
import { LOCALE_CLAIM_STORAGE_KEY, LOCALE_STORAGE_KEY, resolveLocale, setLocale } from '@/i18n/locale';
import { applyDemoDates, applyDemoPageTitle } from '@/modules/demoTripDates';
import { renderCityShell } from '@/modules/cityPage';

/**
 * P-02 (production, 2026-12-17): kyoto.html in Spanish painted "Skip to main content", "Filter by day", "6 days",
 * "Sun 8" and "Activities" for a few seconds before switching, while the navigation was already Spanish. The HTML
 * carries the English fallback and the page module, which writes the Spanish, only runs after its Spanish catalog
 * chunks (lazy, awaited one after another) are in. build/i18nFirstPaintPlugin.ts hides that text before the first paint
 * on a Spanish page and preloads those chunks; initI18n shows the text once it is translated.
 */

const FRONTEND = resolve(__dirname, '..');
const PAGES = readdirSync(FRONTEND).filter((f) => f.endsWith('.html'));
const html = (name: string): string => readFileSync(resolve(FRONTEND, name), 'utf8');
const pending = (): boolean => document.documentElement.hasAttribute(I18N_PENDING_ATTR);

function boot(opts: { spanish?: boolean; preload?: string[]; title?: string } = {}): void {
  (0, eval)(i18nFirstPaintScript(opts));
}

function stubLanguages(languages: readonly string[]): void {
  vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(languages);
}

beforeEach(() => {
  document.documentElement.removeAttribute(I18N_PENDING_ATTR);
  document.head.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLocale(null);
  window.localStorage.removeItem(LOCALE_CLAIM_STORAGE_KEY);
  document.documentElement.removeAttribute(I18N_PENDING_ATTR);
  document.documentElement.lang = 'en';
  document.body.innerHTML = '';
});

describe('the inline first-paint script (P-02)', () => {
  // The same inputs, in the same order, as src/i18n/locale.ts resolveLocale.
  const CASES: { saved: string | null; claim: string | null; languages: string[]; spanish: boolean }[] = [
    { saved: null, claim: null, languages: ['en-US'], spanish: true },
    { saved: null, claim: null, languages: ['es-AR', 'en'], spanish: true },
    { saved: null, claim: null, languages: ['fr-FR', 'es'], spanish: true },
    { saved: null, claim: null, languages: ['fr-FR'], spanish: true },
    { saved: 'es', claim: null, languages: ['en-US'], spanish: true },
    { saved: 'en', claim: 'es', languages: ['es-AR'], spanish: true },
    { saved: 'xx', claim: 'ES_ar', languages: ['en'], spanish: true },
    { saved: null, claim: 'en', languages: ['es'], spanish: true },
    { saved: ' es ', claim: null, languages: [], spanish: true },
    { saved: 'es', claim: null, languages: ['es'], spanish: false },
  ];

  it.each(CASES)('hides the text exactly when the page will be Spanish: %o', ({ saved, claim, languages, spanish }) => {
    if (saved !== null) window.localStorage.setItem(LOCALE_STORAGE_KEY, saved);
    if (claim !== null) window.localStorage.setItem(LOCALE_CLAIM_STORAGE_KEY, claim);
    stubLanguages(languages);
    boot({ spanish });
    expect(pending()).toBe(resolveLocale({ spanishEnabled: spanish, saved, claim, languages }) === 'es');
  });

  it('works with storage blocked (browser languages decide)', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('blocked');
    });
    stubLanguages(['es-ES']);
    boot();
    expect(pending()).toBe(true);
  });

  it('on a Spanish page, preloads the Spanish catalog chunks; on an English page, nothing', () => {
    stubLanguages(['en']);
    boot({ preload: ['/tplan/assets/site-x.js'] });
    expect(document.head.querySelectorAll('link[rel="modulepreload"]')).toHaveLength(0);
    setLocale('es');
    boot({ preload: ['/tplan/assets/core-a.js', '/tplan/assets/site-x.js'] });
    const links = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')];
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/tplan/assets/core-a.js', '/tplan/assets/site-x.js']);
    expect(links.every((l) => l.crossOrigin === 'anonymous' || l.getAttribute('crossorigin') === '')).toBe(true);
  });

  it('shows the English fallback after the bound when the page module never starts', () => {
    vi.useFakeTimers();
    setLocale('es');
    boot();
    expect(pending()).toBe(true);
    vi.advanceTimersByTime(I18N_PENDING_MAX_MS - 1);
    expect(pending()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(pending()).toBe(false);
    expect(I18N_PENDING_MAX_MS).toBe(BOOT_GUARD_SLOW_MS);
  });

  it('is plain inline-safe ES5 (no </script>, no <!--, no arrow functions or let/const)', () => {
    const body = i18nFirstPaintScript({ preload: ['/a.js'] });
    expect(body).not.toMatch(/<\/script|<!--|=>|\blet\b|\bconst\b/);
  });
});

describe('the hidden text is exactly what the page module translates (P-02)', () => {
  it('the style hides every selector while the mark is on, and the runtime removes the same mark', () => {
    expect(RUNTIME_ATTR).toBe(I18N_PENDING_ATTR);
    expect(i18nPendingCss()).toBe(`html[${I18N_PENDING_ATTR}] :is([data-i18n],[data-demo-range],[data-demo-card]){visibility:hidden}`);
  });

  it.each(PAGES)('%s: every element the page module rewrites in the page language is hidden while pending', (name) => {
    const doc = new DOMParser().parseFromString(html(name), 'text/html');
    const rewritten = [...doc.querySelectorAll('[data-i18n], [data-demo-range], [data-demo-card]')];
    const hidden = I18N_PENDING_SELECTORS.join(',');
    expect(rewritten.filter((el) => !el.matches(hidden)).map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
  });

  it.each(PAGES)('%s: gets the inline style and script from the plugin', (name) => {
    const plugin = i18nFirstPaintPlugin();
    (plugin.configResolved as (c: unknown) => void)({ env: {}, base: '/tplan/' });
    const handler = (plugin.transformIndexHtml as { handler: (h: string, ctx: unknown) => { tag: string; children: string; injectTo: string }[] }).handler;
    const tags = handler(html(name), { filename: resolve(FRONTEND, name), path: `/${name}` });
    expect(tags.map((t) => [t.tag, t.injectTo])).toEqual([['style', 'head-prepend'], ['script', 'head-prepend']]);
    expect(tags[1]!.children).toContain('"es":true');
  });

  it('VITE_SPANISH_UI=false ships a script that never hides anything', () => {
    const plugin = i18nFirstPaintPlugin();
    (plugin.configResolved as (c: unknown) => void)({ env: { VITE_SPANISH_UI: 'false' }, base: '/' });
    const handler = (plugin.transformIndexHtml as { handler: (h: string, ctx: unknown) => { children: string }[] }).handler;
    expect(handler('<html></html>', { filename: 'kyoto.html', path: '/kyoto.html' })[1]!.children).toContain('"es":false');
  });

  it('is registered in vite.config.ts before cspPlugin, so the policy hashes it', () => {
    const config = readFileSync(resolve(FRONTEND, 'vite.config.ts'), 'utf8');
    const plugins = config.slice(config.indexOf('plugins: ['));
    expect(plugins.indexOf('i18nFirstPaintPlugin()')).toBeGreaterThan(0);
    expect(plugins.indexOf('i18nFirstPaintPlugin()')).toBeLessThan(plugins.indexOf('cspPlugin()'));
  });
});

describe('the tab title is Spanish from the first paint (P-02: "Japan 2026" on a Spanish page)', () => {
  it.each(PAGES)('%s: the build gives the same Spanish title the page module sets later', (name) => {
    const page = html(name);
    const built = spanishTitle(page);
    expect(built).toBeTruthy();
    setLocale('es');
    const key = /<title data-i18n="([^"]+)">/.exec(page)?.[1];
    if (key) {
      expect(isMessageKey(key)).toBe(true);
      expect(built).toBe(t(key as Parameters<typeof t>[0]));
    } else {
      document.documentElement.innerHTML = page.slice(page.indexOf('<head>'), page.indexOf('</html>'));
      // main.ts order: the catalog text, then the title from the (translated) h1.
      initI18n();
      applyDemoPageTitle();
      expect(built).toBe(document.title);
      expect(built).toContain('Japón');
    }
  });

  it('the script sets it only on a Spanish page', () => {
    document.title = 'Kyoto – Japan 2026';
    stubLanguages(['en']);
    boot({ title: 'Kyoto – Japón 2026' });
    expect(document.title).toBe('Kyoto – Japan 2026');
    setLocale('es');
    boot({ title: 'Kyoto – Japón 2026' });
    expect(document.title).toBe('Kyoto – Japón 2026');
  });

  it('no page text can close the inline script', () => {
    expect(i18nFirstPaintScript({ title: 'a</script><script>alert(1)' })).not.toContain('</script');
    document.title = 'x';
    setLocale('es');
    boot({ title: 'a</script>' });
    expect(document.title).toBe('a</script>');
  });
});

describe('the city page shows its text only once it is Spanish (P-02)', () => {
  function cityBody(name: string): string {
    const page = html(name);
    return page.slice(page.indexOf('<body>') + 6, page.indexOf('</body>'));
  }

  it('kyoto.html: the start-up writes the Spanish, then lifts the mark, in the same task', () => {
    setLocale('es');
    document.body.innerHTML = cityBody('kyoto.html');
    boot();
    expect(pending()).toBe(true);
    // main.ts init(): demo dates, the catalog text, then the city list, all synchronous (no paint in between).
    applyDemoDates();
    initI18n();
    renderCityShell('kyoto');
    expect(pending()).toBe(false);
    const text = document.body.textContent ?? '';
    for (const english of ['Skip to main content', 'Activities', 'Numbered markers match', '6 days']) expect(text).not.toContain(english);
    expect(document.getElementById('day-selector')?.getAttribute('aria-label')).not.toBe('Filter by day');
    const firstDay = document.querySelector('.day-btn')?.textContent ?? '';
    expect(firstDay).not.toBe('Sun 8');
  });
});

describe('which Spanish catalog chunks a page preloads (P-02)', () => {
  const bundle: Record<string, ChunkLike> = {
    'assets/kyoto.js': { type: 'chunk', fileName: 'assets/kyoto.js', imports: ['assets/i18n.js', 'assets/main.js'], dynamicImports: [] },
    'assets/main.js': { type: 'chunk', fileName: 'assets/main.js', imports: ['assets/i18n.js'], dynamicImports: ['assets/site-es.js', 'assets/lazy.js', 'assets/map.js'], moduleIds: ['/r/src/main.ts'] },
    'assets/i18n.js': { type: 'chunk', fileName: 'assets/i18n.js', imports: [], dynamicImports: ['assets/core-es.js'], moduleIds: ['/r/src/i18n/areas/core.ts'] },
    'assets/site-es.js': { type: 'chunk', fileName: 'assets/site-es.js', moduleIds: ['/r/src/i18n/catalog/es/site.ts'] },
    'assets/core-es.js': { type: 'chunk', fileName: 'assets/core-es.js', moduleIds: ['/r/src/i18n/catalog/es/core.ts'] },
    'assets/map.js': { type: 'chunk', fileName: 'assets/map.js', moduleIds: ['/r/src/modules/map.ts'] },
    'assets/lazy.js': { type: 'chunk', fileName: 'assets/lazy.js', imports: [], dynamicImports: ['assets/ai-es.js'], moduleIds: ['/r/src/pages/aiPlanner.ts'] },
    'assets/ai-es.js': { type: 'chunk', fileName: 'assets/ai-es.js', moduleIds: ['C:\\r\\src\\i18n\\catalog\\es\\ai.ts'] },
    'assets/x.css': { type: 'asset', fileName: 'assets/x.css' },
  };

  it('the catalogs awaited by the static graph, not the ones of lazy features or other code', () => {
    expect(spanishCatalogChunks(bundle, ['assets/kyoto.js'])).toEqual(['assets/core-es.js', 'assets/site-es.js']);
    expect(spanishCatalogChunks(bundle, ['assets/lazy.js'])).toEqual(['assets/ai-es.js']);
    expect(spanishCatalogChunks(bundle, ['assets/missing.js', 'assets/x.css'])).toEqual([]);
  });

  it('reads the module scripts of a built page as bundle file names', () => {
    const page = '<script type="module" crossorigin src="/tplan/assets/main-1.js"></script><script src="/x.js"></script><script type="module" async src="/tplan/assets/mapEarly-2.js"></script>';
    expect(moduleScriptFiles(page, '/tplan/')).toEqual(['assets/main-1.js', 'assets/mapEarly-2.js']);
    expect(moduleScriptFiles('<script type="module" crossorigin src="/assets/a.js"></script>', '/')).toEqual(['assets/a.js']);
  });
});
