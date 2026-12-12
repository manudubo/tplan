// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { googleMapsPlaceUrl, isUsablePlaceName, MAPS_QUERY_MAX_CHARS } from '@/modules/mapsLink';

const BASE = 'https://www.google.com/maps/search/?api=1&query=';

describe('googleMapsPlaceUrl', () => {
  it('searches "name, city" so Google resolves the place', () => {
    expect(googleMapsPlaceUrl({ name: 'Tapas', city: 'Madrid' })).toBe(`${BASE}Tapas%2C%20Madrid`);
    expect(googleMapsPlaceUrl({ name: 'Kinkaku-ji', city: 'Kyoto', country: 'Japan', lat: 35.0394, lng: 135.7292 })).toBe(`${BASE}Kinkaku-ji%2C%20Kyoto`);
  });

  it('uses the name alone when there is no city, or the country when only that is known', () => {
    expect(googleMapsPlaceUrl({ name: 'Sagrada Familia' })).toBe(`${BASE}Sagrada%20Familia`);
    expect(googleMapsPlaceUrl({ name: 'Sagrada Familia', country: 'Spain' })).toBe(`${BASE}Sagrada%20Familia%2C%20Spain`);
    expect(googleMapsPlaceUrl({ name: 'Sagrada Familia', city: '', country: '  ' })).toBe(`${BASE}Sagrada%20Familia`);
  });

  it('does not repeat the city when the name already contains it', () => {
    expect(googleMapsPlaceUrl({ name: 'Madrid Atocha station', city: 'Madrid' })).toBe(`${BASE}Madrid%20Atocha%20station`);
    expect(googleMapsPlaceUrl({ name: 'MADRID Atocha', city: 'madrid' })).toBe(`${BASE}MADRID%20Atocha`);
  });

  it('falls back to the coordinates only when there is no usable name', () => {
    expect(googleMapsPlaceUrl({ name: '', lat: 40.41, lng: -3.7 })).toBe(`${BASE}40.41%2C-3.7`);
    expect(googleMapsPlaceUrl({ name: '   ', city: 'Madrid', lat: 40.41, lng: -3.7 })).toBe(`${BASE}40.41%2C-3.7`);
    expect(googleMapsPlaceUrl({ name: 'Pinned place', city: 'Madrid', lat: 40.41234567, lng: -3.7 })).toBe(`${BASE}40.412346%2C-3.7`);
    expect(googleMapsPlaceUrl({ name: '\u0000\u0007', lat: 1, lng: 2 })).toBe(`${BASE}1%2C2`);
  });

  it('is null when there is neither a usable name nor valid coordinates', () => {
    expect(googleMapsPlaceUrl({ name: '' })).toBeNull();
    expect(googleMapsPlaceUrl({ name: 'Pinned place' })).toBeNull();
    expect(googleMapsPlaceUrl({ name: '', lat: NaN, lng: 1 })).toBeNull();
    expect(googleMapsPlaceUrl({ name: '', lat: 91, lng: 1 })).toBeNull();
    expect(googleMapsPlaceUrl({ name: '', lat: 1, lng: 181 })).toBeNull();
    expect(googleMapsPlaceUrl({ name: '', lat: 1 })).toBeNull();
    expect(googleMapsPlaceUrl({ name: '', lat: null, lng: null })).toBeNull();
  });

  it('encodes unicode, spaces and reserved characters', () => {
    expect(googleMapsPlaceUrl({ name: '金閣寺', city: '京都' })).toBe(`${BASE}${encodeURIComponent('金閣寺, 京都')}`);
    expect(googleMapsPlaceUrl({ name: 'Café & Bar #1', city: 'São Paulo' })).toBe(`${BASE}${encodeURIComponent('Café & Bar #1, São Paulo')}`);
    const url = googleMapsPlaceUrl({ name: 'a&b=c?d#e/f', city: 'x' })!;
    expect(new URL(url).searchParams.get('query')).toBe('a&b=c?d#e/f, x');
    expect(new URL(url).searchParams.get('api')).toBe('1');
  });

  it('keeps markup inert: it only ever appears percent-encoded in the query', () => {
    const url = googleMapsPlaceUrl({ name: '<script>alert(1)</script>"\'><img src=x onerror=1>', city: '<b>' })!;
    expect(url).not.toMatch(/[<>"' ]/);
    expect(url.startsWith(BASE)).toBe(true);
    expect(new URL(url).searchParams.get('query')).toContain('<script>alert(1)</script>');
  });

  it('removes control characters and collapses whitespace', () => {
    expect(googleMapsPlaceUrl({ name: ' Ramen\t\n  Ichiran\u0000 ', city: 'Tokyo' })).toBe(`${BASE}Ramen%20Ichiran%2C%20Tokyo`);
    expect(googleMapsPlaceUrl({ name: 'a‮b​c' })).toBe(`${BASE}abc`);
  });

  it('limits very long names and keeps the city part', () => {
    const url = googleMapsPlaceUrl({ name: 'x'.repeat(5000), city: 'Kyoto' })!;
    const q = new URL(url).searchParams.get('query')!;
    expect(q.length).toBeLessThanOrEqual(MAPS_QUERY_MAX_CHARS);
    expect(q.endsWith(', Kyoto')).toBe(true);
    expect(url.length).toBeLessThan(1000);
    const long = googleMapsPlaceUrl({ name: 'y'.repeat(5000), city: 'z'.repeat(5000) })!;
    expect(new URL(long).searchParams.get('query')!.length).toBeLessThanOrEqual(MAPS_QUERY_MAX_CHARS);
  });

  it('never cuts a character in half when it truncates', () => {
    const url = googleMapsPlaceUrl({ name: '𠮷'.repeat(3000) })!;
    expect(() => decodeURIComponent(url.slice(BASE.length))).not.toThrow();
    const q = new URL(url).searchParams.get('query')!;
    expect([...q].every((c) => c === '𠮷')).toBe(true);
  });

  it('is always https://www.google.com/maps/search/ and nothing else', () => {
    const inputs = [
      { name: 'https://evil.example/x', city: '//evil' },
      { name: '@evil.example', city: 'a' },
      { name: '\\\\evil', city: '' },
      { name: 'javascript:alert(1)', city: 'x' },
      { name: '%0d%0aSet-Cookie: a=b', city: '%' },
    ];
    for (const i of inputs) {
      const u = new URL(googleMapsPlaceUrl(i)!);
      expect(u.protocol).toBe('https:');
      expect(u.hostname).toBe('www.google.com');
      expect(u.pathname).toBe('/maps/search/');
      expect(u.username + u.password).toBe('');
      expect([...u.searchParams.keys()]).toEqual(['api', 'query']);
      expect(u.hash).toBe('');
    }
  });

  it('accepts coordinates given as numeric strings, like the API returns them', () => {
    expect(googleMapsPlaceUrl({ name: '', lat: '35.6812', lng: '139.7671' })).toBe(`${BASE}35.6812%2C139.7671`);
  });
});

describe('isUsablePlaceName', () => {
  it.each([
    ['Kinkaku-ji', true], ['金閣寺', true], ['A', true],
    ['', false], ['   ', false], ['Pinned place', false], ['pinned PLACE', false], ['\u0000', false],
  ])('%j -> %s', (name, usable) => {
    expect(isUsablePlaceName(name)).toBe(usable);
  });
});
