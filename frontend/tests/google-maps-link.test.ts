// @vitest-environment node
// WP-13: the reader of pasted Google Maps links (modules/googleMapsLink.ts). Pure, no network.
import { describe, it, expect } from 'vitest';
import { looksLikeMapsLink, readGoogleMapsLink, MAX_STORED_URL } from '@/modules/googleMapsLink';

const point = (text: string) => {
  const r = readGoogleMapsLink(text);
  if (r.kind !== 'point') throw new Error(`expected a point, got ${r.kind} for ${text}`);
  return r;
};

describe('readGoogleMapsLink: the shapes Google Maps hands out', () => {
  it('place page: the !3d!4d pin wins over the viewport centre in @', () => {
    const r = point('https://www.google.com/maps/place/Kinkaku-ji/@35.0300,135.7200,17z/data=!3m1!4b1!4m6!3m5!1s0x600108a:0x1!8m2!3d35.0394!4d135.7292');
    expect([r.lat, r.lng, r.name]).toEqual([35.0394, 135.7292, 'Kinkaku-ji']);
  });

  it('place name: plus signs and escapes become a readable name', () => {
    expect(point('https://www.google.com/maps/place/Tsukiji+Outer+Market/@35.6655,139.7707,17z').name).toBe('Tsukiji Outer Market');
    expect(point('https://www.google.com/maps/place/Caf%C3%A9+Kitsune/@35.6,139.7,15z').name).toBe('Café Kitsune');
  });

  it('viewport link: @lat,lng, with integer or decimal and negative values', () => {
    expect(point('https://www.google.com/maps/@35.6895,139.6917,15z')).toMatchObject({ lat: 35.6895, lng: 139.6917, name: null });
    expect(point('https://www.google.com/maps/@-34.6037,-58.3816,14z')).toMatchObject({ lat: -34.6037, lng: -58.3816 });
    expect(point('https://www.google.com/maps/@35,139,10z')).toMatchObject({ lat: 35, lng: 139 });
  });

  it('query forms: q, query (api=1), ll, center, destination, with a comma or %2C', () => {
    expect(point('https://www.google.com/maps?q=35.0116,135.7681')).toMatchObject({ lat: 35.0116, lng: 135.7681 });
    expect(point('https://www.google.com/maps/search/?api=1&query=35.0116%2C135.7681')).toMatchObject({ lat: 35.0116, lng: 135.7681 });
    expect(point('https://maps.google.com/?ll=35.01,135.76&z=14')).toMatchObject({ lat: 35.01, lng: 135.76 });
    expect(point('https://www.google.com/maps?center=35.01,135.76')).toMatchObject({ lat: 35.01, lng: 135.76 });
    expect(point('https://www.google.com/maps/dir/?api=1&destination=35.01,135.76')).toMatchObject({ lat: 35.01, lng: 135.76 });
  });

  it('coordinates as the path segment of /place or /search', () => {
    expect(point('https://www.google.com/maps/place/35.0116,135.7681')).toMatchObject({ lat: 35.0116, lng: 135.7681, name: null });
    expect(point('https://www.google.com/maps/search/35.0116,+135.7681')).toMatchObject({ lat: 35.0116, lng: 135.7681 });
  });

  it('country domains and a link without the scheme', () => {
    expect(point('https://www.google.co.jp/maps/@35.6,139.7,15z')).toMatchObject({ lat: 35.6, lng: 139.7 });
    expect(point('https://www.google.com.ar/maps/@-34.6,-58.4,15z')).toMatchObject({ lat: -34.6, lng: -58.4 });
    expect(point('google.es/maps/@40.4,-3.7,15z')).toMatchObject({ lat: 40.4, lng: -3.7 });
  });

  it('the Share text of the app: the place name, a line break and the link', () => {
    expect(point('Kinkaku-ji\nhttps://www.google.com/maps/place/Kinkaku-ji/@35.0394,135.7292,17z')).toMatchObject({ lat: 35.0394, lng: 135.7292 });
  });

  it('hands back the canonical https link (no fragment, no credentials) and caps its length', () => {
    expect(point('http://www.google.com/maps/@35.6,139.7,15z#frag').url).toBe('https://www.google.com/maps/@35.6,139.7,15z');
    const long = `https://www.google.com/maps/@35.6,139.7,15z/data=${'x'.repeat(MAX_STORED_URL)}`;
    expect(point(long).url).toBeNull();
  });
});

describe('readGoogleMapsLink: short links are never followed', () => {
  it.each([
    'https://maps.app.goo.gl/AbCdEf123',
    'maps.app.goo.gl/AbCdEf123',
    'https://goo.gl/maps/AbCdEf123',
    'Fushimi Inari\nhttps://maps.app.goo.gl/AbCdEf123',
  ])('%s -> short', (text) => {
    expect(readGoogleMapsLink(text)).toEqual({ kind: 'short' });
    expect(looksLikeMapsLink(text)).toBe(true);
  });
});

describe('readGoogleMapsLink: what it refuses', () => {
  it.each([
    ['not a link', 'Kinkaku-ji Kyoto'],
    ['empty', ''],
    ['a long link with no coordinates', 'https://www.google.com/maps/place/Kinkaku-ji'],
    ['a text-only search', 'https://www.google.com/maps/search/?api=1&query=Kinkaku-ji'],
    ['latitude out of range', 'https://www.google.com/maps/@95.0,135.7,15z'],
    ['longitude out of range', 'https://www.google.com/maps/@35.0,185.7,15z'],
    ['a look-alike host', 'https://www.google.com.evil.example/maps/@35.6,139.7,15z'],
    ['maps text inside another host', 'https://evil.example/?u=google.com/maps/@35.6,139.7,15z'],
    ['a look-alike with credentials', 'https://www.google.com@evil.example/maps/@35.6,139.7,15z'],
    ['a google page that is not maps', 'https://www.google.com/search?q=35.6,139.7'],
    ['another scheme', 'javascript:alert(1)//google.com/maps/@35.6,139.7,15z'],
    ['ftp', 'ftp://www.google.com/maps/@35.6,139.7,15z'],
    ['apple maps', 'https://maps.apple.com/?ll=35.6,139.7'],
  ])('%s -> none', (_name, text) => {
    expect(readGoogleMapsLink(text)).toEqual({ kind: 'none' });
  });

  it('the box treats only Google Maps links as links', () => {
    expect(looksLikeMapsLink('Tokyo Tower')).toBe(false);
    expect(looksLikeMapsLink('https://example.com/maps/@35.6,139.7,15z')).toBe(false);
    expect(looksLikeMapsLink('https://www.google.com/maps/@35.6,139.7,15z')).toBe(true);
  });

  it('survives a very long or hostile string without hanging', () => {
    const hostile = `${'a.'.repeat(5000)}com/${'@'.repeat(5000)}`;
    const t0 = Date.now();
    expect(readGoogleMapsLink(hostile).kind).toBe('none');
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
