// Audit DS-04: the demo's Google Maps table (data/maps.ts) leaked into users' trips. A partial match sent a user's
// "Check-in Hotel ..." to the demo's hotel in Nagoya, and `name in MAPS_URLS` read Object's prototype
// ("constructor" returned a function). Now the lookup is exact on the table's own keys, and only the demo pages use it.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getMapsUrl, hasMapsUrl } from '@/data/maps';
import { ITINERARY } from '@/data/itinerary';
import { placeLinks, resolveActivityMapsUrl } from '@/modules/activityLinks';
import type { Activity } from '@/types';

const DEMO_LINK = /^https:\/\/maps\.app\.goo\.gl\//;

describe('getMapsUrl: exact demo names only', () => {
  it.each([
    ['a user check-in that contains a demo hotel name', 'Check-in Hotel'],
    ['an empty check-in', 'Check-in '],
    ['a check-in at a ryokan in Gion', 'Check-in Ryokan Gion Hatanaka'],
    ['a prefix of a demo name', 'Gio'],
    ['a demo name with more words', 'Ghibli Park Tour'],
    ['Object.prototype key constructor', 'constructor'],
    ['Object.prototype key toString', 'toString'],
    ['Object.prototype key __proto__', '__proto__'],
    ['Object.prototype key hasOwnProperty', 'hasOwnProperty'],
  ])('%s gets no link (%j)', (_label, name) => {
    expect(getMapsUrl(name)).toBeNull();
    expect(hasMapsUrl(name)).toBe(false);
  });

  it('every demo activity and hotel has its link, by its exact name (no drift between the table and the data)', () => {
    const missing: string[] = [];
    for (const city of Object.values(ITINERARY)) {
      if (city.hotel && !getMapsUrl(city.hotel.name)) missing.push(city.hotel.name);
      for (const day of Object.values(city.days)) {
        for (const a of day.activities) if (!a.isGeneric && !getMapsUrl(a.name)) missing.push(a.name);
      }
    }
    expect(missing).toEqual([]);
  });

  it('demo check-ins resolve to their own hotel', () => {
    expect(getMapsUrl('Check-in Hotel Trusty')).toBe(getMapsUrl('Hotel Trusty Nagoya Shirakawa'));
    expect(getMapsUrl('Check-in Amanek Kyoto')).toBe(getMapsUrl('Hotel Amanek Kyoto Kawaramachi Gojo'));
    expect(getMapsUrl('Check-in Amanek Kyoto')).not.toBe(getMapsUrl('Amanek Takayama Hotel'));
  });
});

describe("a user's trip never gets a demo link", () => {
  const act = (name: string): Activity => ({ name, coords: [35.0, 135.7], notes: null });

  it.each(['Check-in Hotel', 'Check-in Ryokan Gion Hatanaka', 'Ghibli Park', 'Gion', 'constructor'])(
    '%j opens a search for the place, not a demo link',
    (name) => {
      const url = resolveActivityMapsUrl(act(name), 'Kyoto');
      expect(url).toMatch(/^https:\/\/www\.google\.com\/maps\/search\//);
      expect(url).not.toMatch(DEMO_LINK);
      expect(placeLinks(act(name), 'Kyoto', false).maps).toBe(url);
    },
  );

  it('only the demo pages import the demo table', () => {
    const root = resolve(__dirname, '../src');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    const importers = walk(root)
      .filter((f) => f.endsWith('.ts') && readFileSync(f, 'utf8').match(/from\s+['"](?:@\/data\/maps|\.\.?\/(?:data\/)?maps)['"]/))
      .map((f) => f.slice(root.length + 1).replace(/\\/g, '/'))
      .sort();
    expect(importers).toEqual(['modules/cityPage.ts', 'modules/map.ts']);
  });
});

// DS-04 follow-up: "Mont Deus Ski Park", "Hounokidaira Ski Area" and its day 2 shared one short link from the source sheet,
// so at least one of the two ski areas opened the wrong place, and nobody could tell which. They now open a search on their
// own coordinates. Two names may share a link only when they are the same place (same coordinates in the itinerary).
describe('no two different demo places share a maps link', () => {
  const text = readFileSync(resolve(__dirname, '../src/data/maps.ts'), 'utf8');
  const table = [...text.matchAll(/^\s*"(.+?)":\s*"(https:[^"]+)"/gm)].map((m) => ({ name: m[1]!, url: m[2]! }));
  const coordsOf = new Map<string, string>();
  const key = (c: readonly number[] | undefined): string => (c ?? []).map((n) => n.toFixed(4)).join(',');
  for (const city of Object.values(ITINERARY)) {
    if (city.hotel) coordsOf.set(city.hotel.name, key(city.hotel.coords));
    for (const day of Object.values(city.days)) for (const a of day.activities) coordsOf.set(a.name, key(a.coords));
  }

  it('each link belongs to one place', () => {
    expect(table.length).toBeGreaterThan(50);
    const byUrl = new Map<string, Set<string>>();
    for (const { name, url } of table) {
      const place = coordsOf.get(name) ?? `unknown place: ${name}`;
      byUrl.set(url, (byUrl.get(url) ?? new Set()).add(place));
    }
    const shared = [...byUrl].filter(([, places]) => places.size > 1).map(([url]) => `${url}: ${table.filter((r) => r.url === url).map((r) => r.name).join(' / ')}`);
    expect(shared).toEqual([]);
  });

  it('the ski areas open a search on their own coordinates (the documented Maps URL format)', () => {
    for (const name of ['Mont Deus Ski Park', 'Hounokidaira Ski Area', 'Hounokidaira Ski (day 2)']) {
      const [lat, lng] = coordsOf.get(name)!.split(',').map(Number);
      expect(getMapsUrl(name)).toBe(`https://www.google.com/maps/search/?api=1&query=${lat},${lng}`);
    }
    expect(getMapsUrl('Mont Deus Ski Park')).not.toBe(getMapsUrl('Hounokidaira Ski Area'));
  });
});
