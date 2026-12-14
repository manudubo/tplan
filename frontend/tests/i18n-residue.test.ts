// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

// BIZ-10 regression guard, updated on purpose for I18N-01. Spanish is now a real language of the app, but it
// lives only in the catalogs: src/i18n/catalog/es/*.ts and the auth catalog src/auth/authMessages.ts. Spanish UI
// strings left in any other source file are strays from before the English pass (tripAdapter "Desde"/"Hasta",
// hotel form "Nombre", legend badge "Opcional") and still fail: a Spanish word outside the catalogs is text that
// no language switch can reach. Demo itinerary content in src/data/ is user data (notes in Spanish) and is excluded.

const root = resolve(__dirname, '..', 'src');
/** The only places Spanish may live. */
const CATALOG_DIR = join(root, 'i18n', 'catalog');
const AUTH_CATALOG = join(root, 'auth', 'authMessages.ts');
const SPANISH_UI = /['"`](?:[^'"`]*\b)?(Desde|Hasta|Nombre|Opcional|Guardar|Cancelar|Eliminar|Buscar|Añadir|Agregar|Editar|Fecha|Sin fechas)\b/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === 'data' || p === CATALOG_DIR ? [] : walk(p);
    return /\.(ts|css)$/.test(name) && !name.endsWith('.test.ts') && p !== AUTH_CATALOG ? [p] : [];
  });
}

describe('no Spanish UI strings in src/ outside the catalogs (BIZ-10, I18N-01)', () => {
  it.each(walk(root).map((p) => [relative(root, p), p]))('%s', (_rel, path) => {
    const offending = readFileSync(path, 'utf8')
      .split('\n')
      .map((line, i) => [i + 1, line] as const)
      .filter(([, line]) => SPANISH_UI.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line));
    expect(offending).toEqual([]);
  });

  it('the paths the guard looks away from are real (a rename must not silently widen the exclusion)', () => {
    expect(statSync(CATALOG_DIR).isDirectory()).toBe(true);
    expect(statSync(AUTH_CATALOG).isFile()).toBe(true);
  });

  it('the guard still catches a stray Spanish label', () => {
    expect(SPANISH_UI.test("label.textContent = 'Guardar cambios';")).toBe(true);
    expect(SPANISH_UI.test("label.textContent = t('common.save');")).toBe(false);
  });
});
