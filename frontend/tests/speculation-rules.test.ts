// @vitest-environment node
// Speculation Rules (Build and delivery, package Q): a moderate prefetch of the public pages only.
// Pins what must never regress: prefetch only (no prerender: it would run the map, the tiles and the
// Keycloak silent check in the background), same origin, never /api or /auth or a signed-in page,
// nothing under Save-Data, and the CSP that lets the inline block run without 'unsafe-inline'.
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { HtmlTagDescriptor } from 'vite';
import {
  LOADER,
  RULES_ELEMENT_ID,
  SPECULATION_EXCLUDED_PATHS,
  SPECULATION_PAGES,
  injectSpeculationRules,
  isSpeculationPage,
  speculationRuleBodies,
  speculationRules,
  speculationRulesJson,
  speculationRulesPlugin,
} from '../build/speculationRules';
import { cspPlugin, inlineScriptHashes, scriptHashSource } from '../build/cspPlugin';

const ROOT = resolve(__dirname, '..');
const DIST = resolve(ROOT, 'dist');
const REQUIRE = process.env['BUNDLE_BUDGET_REQUIRE'] === '1';
const PAGE = '<!doctype html><html><head><title>t</title></head><body></body></html>';

/** Pages that need a signed-in user, or are an auth step: never a speculation target and never carry the rules. */
const PRIVATE_PAGES = ['dashboard', 'trip', 'trip-edit', 'profile', 'recover', 'account-deleted', 'privacy', 'silent-check-sso'];

/** A URLPattern pathname with a regexp group, as the rules use it, evaluated as a RegExp (Node 22 has no URLPattern). */
function pathMatches(pattern: string, path: string): boolean {
  const re = pattern.replace(/[.+?^${}|[\]\\]/g, (c) => (c === '|' ? c : `\\${c}`)).replace(/\*/g, '.*');
  return new RegExp(`^${re}$`).test(path);
}

interface Clause { href_matches?: { pathname?: string; hostname?: string; protocol?: string }; selector_matches?: string; not?: Clause }
function allowAndDeny(base: string) {
  const [rule] = speculationRules(base).prefetch;
  const clauses = rule!.where.and as Clause[];
  return {
    allow: clauses.filter((c) => c.href_matches).map((c) => c.href_matches!.pathname!),
    deny: clauses.filter((c) => c.not?.href_matches).map((c) => c.not!.href_matches!.pathname!),
  };
}
/** Would the rules prefetch this path? (allow patterns match and no deny pattern does) */
function prefetches(base: string, path: string): boolean {
  const { allow, deny } = allowAndDeny(base);
  return allow.every((p) => pathMatches(p, path)) && !deny.some((p) => pathMatches(p, path));
}

describe('the rules', () => {
  it('are prefetch only, moderate, with no prerender anywhere', () => {
    for (const base of ['/tplan/', '/']) {
      const rules = speculationRules(base) as unknown as Record<string, Array<{ eagerness: string }>>;
      expect(Object.keys(rules)).toEqual(['prefetch']);
      expect(rules['prefetch']!.every((r) => r.eagerness === 'moderate')).toBe(true);
      expect(speculationRulesJson(base)).not.toMatch(/prerender|eager"|immediate|conservative/);
    }
  });

  it('target the landing page and the nine city pages, on both hosts (GitHub Pages path and root)', () => {
    for (const base of ['/tplan/', '/']) {
      for (const page of SPECULATION_PAGES) expect(prefetches(base, `${base}${page}.html`), `${base}${page}`).toBe(true);
    }
    expect(SPECULATION_PAGES).toHaveLength(9);
  });

  it('never reach /api, /auth, login or a signed-in page', () => {
    for (const base of ['/tplan/', '/']) {
      for (const bad of ['/api/trips', '/api/me', '/auth/realms/japan-trip/protocol/openid-connect/auth', '/auth/', `${base}api/x`, `${base}auth/x`, `${base}login`]) {
        expect(prefetches(base, bad), bad).toBe(false);
      }
      for (const page of PRIVATE_PAGES) expect(prefetches(base, `${base}${page}.html`), page).toBe(false);
      expect(prefetches(base, `${base}tokyo.html.evil`)).toBe(false);
      expect(prefetches(base, `${base}x/tokyo.html`)).toBe(false);
    }
    expect(SPECULATION_EXCLUDED_PATHS).toEqual(['/api/*', '/auth/*']);
    for (const page of PRIVATE_PAGES) expect(SPECULATION_PAGES as readonly string[]).not.toContain(page);
    // the exclusions are in the rule text itself, not only in the allow-list
    const json = speculationRulesJson('/tplan/');
    expect(json).toContain('/api/*');
    expect(json).toContain('/auth/*');
  });

  it('are same-origin: a pathname pattern with no host, scheme or port, so the document origin is inherited', () => {
    const json = speculationRulesJson('/tplan/');
    expect(json).not.toMatch(/hostname|protocol|port|https?:\/\//);
    expect(json).not.toMatch(/"urls"/); // list rules would name absolute URLs
  });

  it('every target page exists as an entry file of the site', () => {
    for (const page of SPECULATION_PAGES) expect(existsSync(resolve(ROOT, `${page}.html`)), `${page}.html`).toBe(true);
  });
});

describe('the injected block', () => {
  const out = injectSpeculationRules(PAGE, '/tplan/');

  it('puts the data block and the loader in <head>, once', () => {
    expect(out.indexOf(`id="${RULES_ELEMENT_ID}"`)).toBeGreaterThan(-1);
    expect(out.indexOf(`id="${RULES_ELEMENT_ID}"`)).toBeLessThan(out.indexOf('</head>'));
    expect(injectSpeculationRules(out, '/tplan/')).toBe(out);
    expect(speculationRuleBodies(out)).toEqual([speculationRulesJson('/tplan/')]);
  });

  it('the data block is inert JSON, not an executable or speculation script (nothing speculates before the loader allows it)', () => {
    expect(out).toContain('<script type="application/json"');
    expect(out).not.toContain('<script type="speculationrules"');
  });

  it('the loader skips Save-Data and browsers without support, and copies the rules text byte for byte', () => {
    expect(LOADER).toContain('navigator.connection');
    expect(LOADER).toMatch(/c&&c\.saveData\)return/);
    expect(LOADER).toContain('HTMLScriptElement.supports("speculationrules")');
    expect(LOADER).toContain('s.textContent=d.textContent');
    expect(LOADER).not.toMatch(/fetch|XMLHttpRequest|sendBeacon|import\(/);
  });

  it('the loader behaves: no element under Save-Data, one element otherwise', () => {
    const run = (connection: unknown, supports: boolean): string[] => {
      const created: Array<{ type: string; textContent: string }> = [];
      const data = { textContent: speculationRulesJson('/tplan/') };
      const doc = {
        getElementById: (id: string) => (id === RULES_ELEMENT_ID ? data : null),
        createElement: () => { const el = { type: '', textContent: '' }; created.push(el); return el; },
        head: { appendChild: () => undefined },
      };
      const win = { HTMLScriptElement: { supports: (t: string) => supports && t === 'speculationrules' } };
      new Function('navigator', 'window', 'HTMLScriptElement', 'document', LOADER)({ connection }, win, win.HTMLScriptElement, doc);
      return created.map((c) => `${c.type}:${c.textContent}`);
    };
    expect(run({ saveData: true }, true)).toEqual([]);
    expect(run({ saveData: false }, false)).toEqual([]);
    expect(run(undefined, true)).toEqual([`speculationrules:${speculationRulesJson('/tplan/')}`]);
    expect(run({ saveData: false }, true)).toHaveLength(1);
  });
});

describe('which pages carry it', () => {
  it('only the public pages', () => {
    for (const page of SPECULATION_PAGES) expect(isSpeculationPage(`${page}.html`), page).toBe(true);
    expect(isSpeculationPage('/abs/path/tokyo.html')).toBe(true);
    for (const page of PRIVATE_PAGES) expect(isSpeculationPage(`${page}.html`), page).toBe(false);
    expect(isSpeculationPage('tokyo.html.bak')).toBe(false);
  });

  it('the Vite plugin injects into a public page and leaves a private one alone', () => {
    const plugin = speculationRulesPlugin() as unknown as {
      configResolved: (c: { base: string }) => void;
      transformIndexHtml: { handler: (html: string, ctx: { filename: string }) => string };
    };
    plugin.configResolved({ base: '/' });
    expect(plugin.transformIndexHtml.handler(PAGE, { filename: '/x/frontend/index.html' })).toContain(speculationRulesJson('/'));
    for (const page of PRIVATE_PAGES) expect(plugin.transformIndexHtml.handler(PAGE, { filename: `/x/frontend/${page}.html` })).toBe(PAGE);
  });
});

describe('the CSP', () => {
  const html = injectSpeculationRules(PAGE, '/tplan/');

  it('hashes the loader and the rules text, with no unsafe-inline and no new keyword', () => {
    const hashes = inlineScriptHashes(html);
    expect(hashes).toContain(scriptHashSource(LOADER));
    expect(hashes).toContain(scriptHashSource(speculationRulesJson('/tplan/')));
  });

  it('cspPlugin puts both hashes in script-src of a page that has the block, and none for a page without', () => {
    const plugin = cspPlugin() as unknown as {
      configResolved: (c: unknown) => void;
      transformIndexHtml: { handler: (html: string, ctx: { path: string }) => HtmlTagDescriptor[] };
    };
    plugin.configResolved({ command: 'build', env: { VITE_API_URL: '/api', VITE_KEYCLOAK_URL: '/auth' }, logger: { warn: () => undefined } });
    const csp = (h: string) => String((plugin.transformIndexHtml.handler(h, { path: '/x.html' })[0]!.attrs as Record<string, string>)['content']);
    const scriptSrc = (c: string) => /script-src ([^;]*)/.exec(c)![1]!;
    const withBlock = scriptSrc(csp(html));
    expect(withBlock).toContain(scriptHashSource(LOADER));
    expect(withBlock).toContain(scriptHashSource(speculationRulesJson('/tplan/')));
    expect(withBlock).not.toMatch(/unsafe-inline|unsafe-eval|inline-speculation-rules/);
    expect(scriptSrc(csp(PAGE))).toBe("'self'");
  });
});

describe.skipIf(!existsSync(DIST) && !REQUIRE)('the built pages', () => {
  const pages = existsSync(DIST) ? readdirSync(DIST).filter((f) => f.endsWith('.html')) : [];
  const meta = (html: string): string => /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1]?.replace(/&#39;/g, "'") ?? '';

  it('the build exists', () => {
    expect(pages.length).toBeGreaterThan(10);
  });

  it('public pages carry the block, and their CSP lets it run; no other page has it', () => {
    for (const file of pages) {
      const html = readFileSync(resolve(DIST, file), 'utf8');
      const name = file.replace(/\.html$/, '');
      const has = html.includes(`id="${RULES_ELEMENT_ID}"`);
      expect(has, file).toBe((SPECULATION_PAGES as readonly string[]).includes(name));
      if (!has) {
        expect(html, file).not.toMatch(/speculationrules/i);
        continue;
      }
      const scriptSrc = /script-src ([^;]*)/.exec(meta(html))![1]!;
      const bodies = speculationRuleBodies(html);
      expect(bodies, file).toHaveLength(1);
      expect(scriptSrc, file).toContain(scriptHashSource(bodies[0]!));
      // every inline script of the page (the loader included) is hashed
      for (const hash of inlineScriptHashes(html, file)) expect(scriptSrc, file).toContain(hash);
      const rules = JSON.parse(bodies[0]!) as { prefetch: Array<{ eagerness: string }> };
      expect(Object.keys(rules)).toEqual(['prefetch']);
      expect(rules.prefetch.every((r) => r.eagerness === 'moderate')).toBe(true);
      expect(bodies[0], file).not.toMatch(/prerender/);
    }
  });
});
