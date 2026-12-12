// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { COUNTRIES, countryName, isCountryCode } from '@/data/countries';
import {
  codeForCountryName, derivedCountryCodes, describeCountries, searchCountries, tripCountryCodes, tripCountryLabels, MAX_TRIP_COUNTRIES,
} from '@/modules/countries';

describe('ISO 3166-1 list', () => {
  it('has the 249 officially assigned codes, each once, upper-case alpha-2', () => {
    expect(COUNTRIES).toHaveLength(249);
    expect(new Set(COUNTRIES.map((c) => c.code)).size).toBe(249);
    for (const c of COUNTRIES) expect(c.code).toMatch(/^[A-Z]{2}$/);
  });

  it('names are non-empty, unique and sorted', () => {
    const names = COUNTRIES.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.every((n) => n.trim().length > 0)).toBe(true);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, 'en')));
  });

  it('knows the codes the owner uses', () => {
    expect(countryName('JP')).toBe('Japan');
    expect(countryName('ES')).toBe('Spain');
    expect(countryName('ZZ')).toBe('ZZ');
    expect(isCountryCode('AR')).toBe(true);
    expect(isCountryCode('ar')).toBe(false);
    expect(isCountryCode('XX')).toBe(false);
  });

  it('carries no flag or emoji character', () => {
    const emoji = /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]/u;
    for (const c of COUNTRIES) expect(emoji.test(c.name)).toBe(false);
  });
});

describe('searchCountries', () => {
  it('finds by name, case and accent insensitive', () => {
    expect(searchCountries('japan')[0]?.code).toBe('JP');
    expect(searchCountries('JAPAN')[0]?.code).toBe('JP');
    expect(searchCountries('turkiye')[0]?.code).toBe('TR');
    expect(searchCountries('cote')[0]?.code).toBe('CI');
    expect(searchCountries('  spa ')[0]?.code).toBe('ES');
  });

  it('finds by alpha-2 code, exact code first', () => {
    expect(searchCountries('jp')[0]?.code).toBe('JP');
    expect(searchCountries('es')[0]?.code).toBe('ES');
  });

  it('ranks names that start with the text before names that only contain it', () => {
    const codes = searchCountries('india').map((c) => c.code);
    expect(codes[0]).toBe('IN');
    expect(codes.indexOf('IO')).toBeGreaterThan(codes.indexOf('IN'));
  });

  it('accepts Spanish names (the geocoder answers in Spanish)', () => {
    expect(searchCountries('japón')[0]?.code).toBe('JP');
    expect(searchCountries('españa')[0]?.code).toBe('ES');
    expect(searchCountries('estados unidos')[0]?.code).toBe('US');
  });

  it('leaves out what is already chosen and caps the list', () => {
    expect(searchCountries('jp', ['JP']).map((c) => c.code)).not.toContain('JP');
    expect(searchCountries('a', [], 5)).toHaveLength(5);
  });

  it('empty or symbol-only text lists nothing special and never throws', () => {
    expect(searchCountries('')).toEqual([]);
    expect(searchCountries('   ')).toEqual([]);
    expect(() => searchCountries('(*[\\')).not.toThrow();
    expect(searchCountries('zzzzqqq')).toEqual([]);
  });
});

describe('codeForCountryName', () => {
  it.each([
    ['Japan', 'JP'], ['japan', 'JP'], ['Japón', 'JP'], ['Spain', 'ES'], ['España', 'ES'], ['USA', 'US'],
    ['United States', 'US'], ['Estados Unidos', 'US'], ['UK', 'GB'], ['Reino Unido', 'GB'], ['England', 'GB'],
    ['Czech Republic', 'CZ'], ['Czechia', 'CZ'], ['Turkey', 'TR'], ['Türkiye', 'TR'], ['South Korea', 'KR'],
    ['JP', 'JP'], ['  Japan  ', 'JP'], ['Argentina', 'AR'], ['Países Bajos', 'NL'],
  ])('%s -> %s', (name, code) => {
    expect(codeForCountryName(name)).toBe(code);
  });

  it.each(['', '   ', 'Atlantis', 'Kyoto', 'XX', '日本国'])('%j is not a country', (name) => {
    expect(codeForCountryName(name)).toBeNull();
  });
});

describe('derived and chosen trip countries', () => {
  const dests = (...c: string[]) => c.map((country) => ({ country }));

  it('derives codes from destination names, in order, without duplicates, ignoring unknown names', () => {
    expect(derivedCountryCodes(dests('Japan', 'Spain', 'Japan', 'Atlantis', ''))).toEqual(['JP', 'ES']);
    expect(derivedCountryCodes([])).toEqual([]);
  });

  it('a chosen list wins over the derived one', () => {
    expect(tripCountryCodes({ countries: ['PT'], destinations: dests('Spain') })).toEqual({ codes: ['PT'], source: 'chosen' });
  });

  it('an empty or missing chosen list falls back to the destinations (old trips keep working)', () => {
    expect(tripCountryCodes({ countries: [], destinations: dests('Spain', 'Portugal') })).toEqual({ codes: ['ES', 'PT'], source: 'derived' });
    expect(tripCountryCodes({ destinations: dests('Japan') })).toEqual({ codes: ['JP'], source: 'derived' });
  });

  it('no country information at all: no codes, nothing to restrict', () => {
    expect(tripCountryCodes({ countries: [], destinations: [] })).toEqual({ codes: [], source: 'none' });
    expect(tripCountryCodes({ destinations: dests('', 'Atlantis') })).toEqual({ codes: [], source: 'none' });
  });

  it('upper-cases stored codes and drops invalid ones instead of sending them to the geocoder', () => {
    expect(tripCountryCodes({ countries: ['jp', 'J1', 'ZZ9', 'ES'], destinations: [] }).codes).toEqual(['JP', 'ES']);
  });

  it('exposes the same cap as the API', () => {
    expect(MAX_TRIP_COUNTRIES).toBe(30);
  });

  it('describes a list of codes in words for hints', () => {
    expect(describeCountries([])).toBe('');
    expect(describeCountries(['JP'])).toBe('Japan');
    expect(describeCountries(['ES', 'PT'])).toBe('Spain and Portugal');
    expect(describeCountries(['ES', 'PT', 'FR'])).toBe('Spain, Portugal and France');
    expect(describeCountries(['ES', 'PT', 'FR', 'IT', 'DE'])).toBe('Spain, Portugal, France and 2 more');
  });
});

describe('tripCountryLabels (trip page header)', () => {
  const dests = (...c: string[]) => c.map((country) => ({ country }));

  it('lists the chosen countries by name', () => {
    expect(tripCountryLabels({ countries: ['JP', 'ES'], destinations: dests('Portugal') })).toEqual(['Japan', 'Spain']);
  });

  it('old trips: the distinct countries written on the destinations, in the app language when known (UX-09)', () => {
    expect(tripCountryLabels({ countries: [], destinations: dests('Japan', ' japan ', 'España', '') })).toEqual(['Japan', 'Spain']);
    expect(tripCountryLabels({ destinations: dests('Atlantis') })).toEqual(['Atlantis']);
  });

  it('nothing known: empty', () => {
    expect(tripCountryLabels({ countries: [], destinations: [] })).toEqual([]);
  });
});
