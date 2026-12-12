// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, normalize, resolve } from 'node:path';

/**
 * The catalogs are split by text area (src/i18n/catalog/en/<area>.ts, es/<area>.ts) and a page loads only the areas it
 * shows (`import '@/i18n/areas/<area>'` in its code). `core` is loaded by src/i18n/index.ts for every page. This test fails
 * when a page can reach a message whose area it does not load: the visitor would see the key instead of the text.
 * "Reach" is read from the import graph of each page (static and dynamic imports), which is conservative: a module that
 * is imported but not used on a page still counts.
 */

const FRONTEND = resolve(__dirname, '..');
const SRC = join(FRONTEND, 'src');
const CATALOG = join(SRC, 'i18n', 'catalog');

const english = import.meta.glob('/src/i18n/catalog/en/*.ts', { eager: true }) as Record<string, { en: Record<string, unknown> }>;
const spanish = import.meta.glob('/src/i18n/catalog/es/*.ts', { eager: true }) as Record<string, { es: Record<string, unknown> }>;

const areaOfFile = (path: string): string => basename(path, '.ts');
const KEY_AREA = new Map<string, string>();
const AREAS = Object.keys(english).map(areaOfFile).sort();
for (const [path, mod] of Object.entries(english)) {
  for (const key of Object.keys(mod.en)) {
    if (KEY_AREA.has(key)) throw new Error(`key ${key} is in two areas: ${KEY_AREA.get(key)} and ${areaOfFile(path)}`);
    KEY_AREA.set(key, areaOfFile(path));
  }
}

function resolveImport(spec: string, from: string): string | null {
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : spec.startsWith('.') ? normalize(join(dirname(from), spec)) : null;
  if (!base) return null;
  for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) if (existsSync(candidate)) return candidate;
  return null;
}

function closure(entry: string): Set<string> {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const next = resolveImport(m[1]!, file);
      if (next) visit(next);
    }
  };
  visit(entry);
  return seen;
}

interface PageInfo { name: string; files: Set<string>; html: string }

const PAGES: PageInfo[] = readdirSync(FRONTEND)
  .filter((n) => n.endsWith('.html'))
  .flatMap((name) => {
    const html = readFileSync(join(FRONTEND, name), 'utf8');
    const entry = /<script type="module" src="\/src\/([^"]+)"/.exec(html)?.[1];
    return entry ? [{ name, files: closure(join(SRC, entry)), html }] : [];
  });

const isI18nFile = (file: string): boolean => file.startsWith(join(SRC, 'i18n'));

function loadedAreas(page: PageInfo): Set<string> {
  const areas = new Set<string>(['core']);
  for (const file of page.files) {
    for (const m of readFileSync(file, 'utf8').matchAll(/['"]@\/i18n\/areas\/(\w+)['"]/g)) areas.add(m[1]!);
  }
  return areas;
}

function usedKeys(page: PageInfo): Map<string, string> {
  const blob = [...page.files].filter((f) => !isI18nFile(f)).map((f) => ({ f, text: readFileSync(f, 'utf8') }));
  const found = new Map<string, string>();
  for (const key of KEY_AREA.keys()) {
    const quoted = [`'${key}'`, `"${key}"`, `:${key}`];
    const where = blob.find(({ text }) => quoted.some((q) => text.includes(q)))?.f ?? (quoted.some((q) => page.html.includes(q)) ? page.name : null);
    if (where) found.set(key, where);
  }
  return found;
}

describe('text areas', () => {
  it('there is an English and a Spanish file and a loader for every area, and the loader of core exists', () => {
    expect(AREAS).toContain('core');
    expect(Object.keys(spanish).map(areaOfFile).sort()).toEqual(AREAS);
    for (const area of AREAS) expect(existsSync(join(SRC, 'i18n', 'areas', `${area}.ts`)), `areas/${area}.ts`).toBe(true);
  });

  it('src/i18n/index.ts loads core for every page', () => {
    expect(readFileSync(join(SRC, 'i18n', 'index.ts'), 'utf8')).toContain("import './areas/core';");
  });

  it('the pages were found', () => {
    expect(PAGES.map((p) => p.name)).toEqual(expect.arrayContaining(['dashboard.html', 'profile.html', 'trip.html', 'trip-edit.html', 'index.html']));
  });

  it('no area is named like a lazy chunk the e2e specs block (map, overviewMap)', () => {
    // tests/e2e/map-chunk-failure.spec.ts aborts /assets/map-*.js; an area called "map" would be blocked with it.
    expect(AREAS).not.toContain('map');
    expect(AREAS).not.toContain('overviewMap');
  });

  it.each(PAGES.map((p) => [p.name, p] as const))('%s loads every area its code can reach', (_name, page) => {
    const loaded = loadedAreas(page);
    const missing: string[] = [];
    for (const [key, where] of usedKeys(page)) {
      const area = KEY_AREA.get(key)!;
      if (!loaded.has(area)) missing.push(`${key} (area ${area}, used in ${basename(where)}): import '@/i18n/areas/${area}' from this page's code`);
    }
    expect(missing).toEqual([]);
  });

  it('every area other than core is loaded by at least one page (no orphan area)', () => {
    const all = new Set(PAGES.flatMap((p) => [...loadedAreas(p)]));
    for (const area of AREAS) expect(all.has(area), `area ${area} is not loaded by any page`).toBe(true);
  });

  it('a page does not load an area it cannot reach (nothing is carried for nothing)', () => {
    const superfluous: string[] = [];
    for (const page of PAGES) {
      const used = new Set([...usedKeys(page).keys()].map((k) => KEY_AREA.get(k)!));
      for (const area of loadedAreas(page)) if (area !== 'core' && !used.has(area)) superfluous.push(`${page.name}: ${area}`);
    }
    expect(superfluous).toEqual([]);
    // Synchronous static analysis of every page's import graph (about 15 s on a busy machine): Vitest 5
    // enforces the per-test timeout on synchronous work too, so give it room.
  }, 120_000);

  it('the English and Spanish area files have the same keys', () => {
    for (const area of AREAS) {
      const en = english[`/src/i18n/catalog/en/${area}.ts`]!.en;
      const es = spanish[`/src/i18n/catalog/es/${area}.ts`]!.es;
      expect(Object.keys(es).sort(), area).toEqual(Object.keys(en).sort());
    }
    expect(existsSync(join(CATALOG, 'keys.ts'))).toBe(true);
  });
});
