import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Audit 2026-12-12, DS-04 follow-up: seed.ts says it reproduces the demo of frontend/src/data/itinerary.ts, and its
// own maps table is keyed by those names. The frontend renamed some places (05-12: "Hamarikyu Gardens", "Kamo River",
// "Free day", ...) and the seed kept the old names, so a seeded trip and the demo disagreed on what a place is called.
// Both files are read as text: the seed runs its script on import and the frontend is another package.

interface Act { name: string; lat: number; lng: number }

function activities(path: string): Act[] {
  const text = readFileSync(resolve(__dirname, path), 'utf8');
  const re = /\{\s*name:\s*(['"])(.+?)\1,\s*coords:\s*\[\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\]/g;
  return [...text.matchAll(re)].map((m) => ({ name: m[2]!, lat: Number(m[3]), lng: Number(m[4]) }));
}

describe('the seeded demo is the frontend demo (DS-04)', () => {
  const seed = activities('./seed.ts');
  const demo = activities('../../../frontend/src/data/itinerary.ts');

  it('has the same places, in the same order, with the same names and coordinates', () => {
    expect(seed.length).toBeGreaterThan(50);
    expect(seed).toEqual(demo);
  });

  it('every place of the seed maps table is a place or a hotel of the seed', () => {
    const text = readFileSync(resolve(__dirname, './seed.ts'), 'utf8');
    const table = text.slice(text.indexOf('const MAPS_URLS'), text.indexOf('function getMapsUrl'));
    const keys = [...table.matchAll(/^\s*(['"])(.+?)\1:\s*'https:/gm)].map((m) => m[2]!);
    const named = new Set(seed.map((a) => a.name.replace(/^Check-in /, '')));
    const hotels = new Set([...text.matchAll(/hotel:\s*\{\s*name:\s*(['"])(.+?)\1/g)].map((m) => m[2]!));
    expect(keys.filter((k) => !named.has(k) && !hotels.has(k))).toEqual([]);
  });

  // DS-04 follow-up: Mont Deus and Hounokidaira shared one short link of the source sheet; each now opens a search on its
  // own coordinates. Two names may share a link only when they are the same place (same coordinates).
  it('no two different places of the seed share a maps link', () => {
    const text = readFileSync(resolve(__dirname, './seed.ts'), 'utf8');
    const table = text.slice(text.indexOf('const MAPS_URLS'), text.indexOf('function getMapsUrl'));
    const rows = [...table.matchAll(/^\s*(['"])(.+?)\1:\s*'(https:[^']+)'/gm)].map((m) => ({ name: m[2]!, url: m[3]! }));
    expect(rows.length).toBeGreaterThan(50);
    const hotels = [...text.matchAll(/hotel:\s*\{\s*name:\s*(['"])(.+?)\1,\s*coords:\s*\[\s*([-\d.]+)\s*,\s*([-\d.]+)/g)]
      .map((m) => ({ name: m[2]!, lat: Number(m[3]), lng: Number(m[4]) }));
    const coordsOf = new Map([...seed, ...hotels].map((a) => [a.name, `${a.lat},${a.lng}`]));
    const byUrl = new Map<string, Set<string>>();
    for (const { name, url } of rows) byUrl.set(url, (byUrl.get(url) ?? new Set()).add(coordsOf.get(name) ?? `unknown place: ${name}`));
    const shared = [...byUrl].filter(([, places]) => places.size > 1).map(([url]) => `${url}: ${rows.filter((r) => r.url === url).map((r) => r.name).join(' / ')}`);
    expect(shared).toEqual([]);
    expect(rows.find((r) => r.name === 'Mont Deus Ski Park')?.url).toBe('https://www.google.com/maps/search/?api=1&query=36.0864,137.3181');
    expect(rows.find((r) => r.name === 'Hounokidaira Ski Area')?.url).toBe('https://www.google.com/maps/search/?api=1&query=36.23,137.58');
  });
});
