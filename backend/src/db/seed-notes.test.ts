import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_SEED_LOCALE, SEED_NOTES_ES, seedLocale, seedNote } from './seed-notes';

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
