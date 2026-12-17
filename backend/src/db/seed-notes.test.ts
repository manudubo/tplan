import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_SEED_LOCALE, SEED_NAMES, SEED_NOTES_ES, seedLocale, seedName, seedNote } from './seed-notes';

// Audit 2026-12-12, pending "Notas del seed en el idioma de la app": the seed wrote Spanish notes (with "Free day" and
// "Bus info" in English in the middle) whatever language the app was in. Its data now carries the frontend demo's English
// notes, and SEED_LOCALE=es writes the Spanish of each one. seed.ts and the frontend are read as text: the seed runs its
// script on import and the frontend is another package.

const NOTE = /\{\s*name:\s*(['"])(.+?)\1,\s*coords:\s*\[[^\]]*\],\s*notes:\s*(null|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g;

function notes(path: string): { name: string; note: string | null }[] {
  const text = readFileSync(resolve(__dirname, path), 'utf8');
  return [...text.matchAll(NOTE)].map((m) => ({ name: m[2]!, note: m[3] === 'null' ? null : (m[4] ?? m[5] ?? '').replace(/\\'/g, "'") }));
}

describe('the notes of the seeded demo follow the app language', () => {
  const seed = notes('./seed.ts');
  const demo = notes('../../../frontend/src/data/itinerary.ts');

  it('the seed data carries the English notes of the frontend demo, place by place', () => {
    expect(seed.length).toBeGreaterThan(50);
    expect(seed).toEqual(demo);
  });

  it('every note has its Spanish, and the Spanish has no English leftovers of the old seed', () => {
    const missing = [...new Set(seed.map((s) => s.note).filter((n): n is string => n !== null))].filter((n) => !(n in SEED_NOTES_ES));
    expect(missing).toEqual([]);
    expect(seedNote('Free day', 'es')).toBe('Día libre');
    expect(seedNote('Bus info: nouhibus.co.jp', 'es')).toBe('Información de buses: nouhibus.co.jp');
    expect(Object.keys(SEED_NOTES_ES).filter((en) => !seed.some((s) => s.note === en))).toEqual([]);
  });

  it('English by default (the app default), Spanish with SEED_LOCALE=es, and nothing seeded on an unknown value', () => {
    expect(DEFAULT_SEED_LOCALE).toBe('en');
    expect(seedLocale({})).toBe('en');
    expect(seedLocale({ SEED_LOCALE: '' })).toBe('en');
    expect(seedLocale({ SEED_LOCALE: ' ES ' })).toBe('es');
    expect(() => seedLocale({ SEED_LOCALE: 'fr' })).toThrow(/SEED_LOCALE/);
    expect(seedNote('Reserved 19:00', 'en')).toBe('Reserved 19:00');
    expect(seedNote('Reserved 19:00', 'es')).toBe('Reservado 19:00');
    expect(seedNote(null, 'es')).toBeNull();
  });

  it('seed.ts writes each note through seedNote with the locale read before anything is written', () => {
    const text = readFileSync(resolve(__dirname, './seed.ts'), 'utf8');
    expect(text).toContain('notes: seedNote(act.notes, locale)');
    expect(text.indexOf('const locale = seedLocale()')).toBeLessThan(text.indexOf('createDb('));
  });
});

// P-01 (production, 2026-12-17): the demo mixed languages ("Parque Maruyama" in English, "Pontocho Alley" in Spanish).
// The frontend demo now shows each name and note in the app language (frontend/src/data/demoText.ts); a seeded trip must
// read the same as the demo in the same language, so the seed's names and notes go through the same text.
describe('the names and notes of the seeded demo are the frontend demo text (P-01)', () => {
  const seed = notes('./seed.ts');
  // English: only the keys that are not English already (demoText.ts); Spanish: every key (demoText.es.ts).
  const table = (file: string): Map<string, string> => new Map(
    [...readFileSync(resolve(__dirname, `../../../frontend/src/data/${file}`), 'utf8').matchAll(/^\s*"(.+?)": "(.*)",$/gm)].map((m) => [m[1]!, m[2]!]),
  );
  const en = table('demoText.ts');
  const es = table('demoText.es.ts');
  const demo = new Map([...es.keys()].map((k) => [k, { en: en.get(k) ?? k, es: es.get(k)! }]));

  it('every place name reads in each language as the frontend demo shows it', () => {
    expect(demo.size).toBeGreaterThan(100);
    const differ = seed.flatMap(({ name }) => (['en', 'es'] as const)
      .filter((l) => seedName(name, l) !== demo.get(name)?.[l])
      .map((l) => `${name} (${l}): seed "${seedName(name, l)}", demo "${demo.get(name)?.[l]}"`));
    expect(differ).toEqual([]);
    expect(seedName('Parque Maruyama', 'en')).toBe('Maruyama Park');
    expect(seedName('Pontocho Alley', 'es')).toBe('Callejón Pontocho');
    expect(seedName('Gion', 'es')).toBe('Gion');
    expect(Object.keys(SEED_NAMES).filter((k) => !seed.some((s) => s.name === k))).toEqual([]);
  });

  it('every note reads in each language as the frontend demo shows it', () => {
    const differ = [...new Set(seed.map((s) => s.note).filter((n): n is string => n !== null))].flatMap((note) => (['en', 'es'] as const)
      .filter((l) => seedNote(note, l) !== demo.get(note)?.[l])
      .map((l) => `${note} (${l}): seed "${seedNote(note, l)}", demo "${demo.get(note)?.[l]}"`));
    expect(differ).toEqual([]);
    expect(Object.keys(SEED_NOTES_ES).length).toBeGreaterThan(30);
  });

  it('seed.ts writes each name through seedName and keeps the stable key for the maps link', () => {
    const source = readFileSync(resolve(__dirname, './seed.ts'), 'utf8');
    expect(source).toContain('name: seedName(act.name, locale)');
    expect(source).toContain('const mapsUrl = getMapsUrl(act.name)');
  });
});
