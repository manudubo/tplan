// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  boundingViewbox, FAR_PLACE_LABEL_KM, haversineKm, MAX_PLACE_DISTANCE_KM, scopeResults, scopedSearch, distanceNotice,
} from '@/modules/placeScope';
import type { NominatimResult } from '@/modules/geocoder';

const hit = (name: string, lat: number, lon: number): NominatimResult => ({ lat: String(lat), lon: String(lon), display_name: name });

const MADRID = { lat: 40.4168, lng: -3.7038 };

describe('constants', () => {
  it('the cap is 400 km and the distance label starts at 30 km', () => {
    expect(MAX_PLACE_DISTANCE_KM).toBe(400);
    expect(FAR_PLACE_LABEL_KM).toBe(30);
  });
});

describe('haversineKm', () => {
  it('is 0 for the same point and symmetric', () => {
    expect(haversineKm(MADRID, MADRID)).toBe(0);
    const toledo = { lat: 39.8628, lng: -4.0273 };
    expect(haversineKm(MADRID, toledo)).toBeCloseTo(haversineKm(toledo, MADRID), 6);
  });

  it('Madrid to Toledo is about 62 km, Takayama to Shirakawa-go about 50 km, Madrid to Barcelona about 505 km', () => {
    expect(haversineKm(MADRID, { lat: 39.8628, lng: -4.0273 })).toBeGreaterThan(55);
    expect(haversineKm(MADRID, { lat: 39.8628, lng: -4.0273 })).toBeLessThan(70);
    expect(haversineKm({ lat: 36.14, lng: 137.25 }, { lat: 36.2578, lng: 136.9061 })).toBeLessThan(45);
    const bcn = haversineKm(MADRID, { lat: 41.3874, lng: 2.1686 });
    expect(bcn).toBeGreaterThan(480);
    expect(bcn).toBeLessThan(520);
  });

  it('wraps the antimeridian: Fiji (179.9E) to Taveuni (179.9W) is a few km, not 20000', () => {
    expect(haversineKm({ lat: -16.5, lng: 179.9 }, { lat: -16.5, lng: -179.9 })).toBeLessThan(30);
  });

  it('works at the poles', () => {
    expect(haversineKm({ lat: 90, lng: 0 }, { lat: 90, lng: 120 })).toBeCloseTo(0, 3);
    expect(haversineKm({ lat: 89.9, lng: 0 }, { lat: 89.9, lng: 180 })).toBeCloseTo(22, 0);
  });
});

describe('boundingViewbox', () => {
  it('is a minLng,minLat,maxLng,maxLat box about 400 km around the centre', () => {
    const [minLng, minLat, maxLng, maxLat] = boundingViewbox(MADRID.lat, MADRID.lng, 400)!.split(',').map(Number) as [number, number, number, number];
    expect(minLat).toBeCloseTo(40.4168 - 3.597, 1);
    expect(maxLat).toBeCloseTo(40.4168 + 3.597, 1);
    expect(minLng).toBeLessThan(-3.7038 - 4);
    expect(maxLng).toBeGreaterThan(-3.7038 + 4);
    expect(minLng).toBeLessThan(maxLng);
  });

  it('covers every point within the cap (the box contains the circle)', () => {
    const [minLng, minLat, maxLng, maxLat] = boundingViewbox(MADRID.lat, MADRID.lng, 400)!.split(',').map(Number) as [number, number, number, number];
    for (let bearing = 0; bearing < 360; bearing += 15) {
      const d = 399 / 6371;
      const b = (bearing * Math.PI) / 180;
      const la1 = (MADRID.lat * Math.PI) / 180;
      const lo1 = (MADRID.lng * Math.PI) / 180;
      const la2 = Math.asin(Math.sin(la1) * Math.cos(d) + Math.cos(la1) * Math.sin(d) * Math.cos(b));
      const lo2 = lo1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la1), Math.cos(d) - Math.sin(la1) * Math.sin(la2));
      const lat = (la2 * 180) / Math.PI;
      const lng = (lo2 * 180) / Math.PI;
      expect(lat).toBeGreaterThanOrEqual(minLat);
      expect(lat).toBeLessThanOrEqual(maxLat);
      expect(lng).toBeGreaterThanOrEqual(minLng);
      expect(lng).toBeLessThanOrEqual(maxLng);
    }
  });

  it('is null when the box would cross the antimeridian (the distance filter alone applies)', () => {
    expect(boundingViewbox(-16.5, 179.9, 400)).toBeNull();
    expect(boundingViewbox(-16.5, -179.9, 400)).toBeNull();
    expect(boundingViewbox(64.8, 178, 400)).toBeNull();
  });

  it('is null near a pole, where longitude degrees shrink to nothing', () => {
    expect(boundingViewbox(88, 10, 400)).toBeNull();
    expect(boundingViewbox(-89.5, 0, 400)).toBeNull();
    expect(boundingViewbox(78.2, 15.6, 400)).not.toBeNull(); // Longyearbyen is fine
  });

  it('is null for unusable input', () => {
    expect(boundingViewbox(NaN, 0, 400)).toBeNull();
    expect(boundingViewbox(0, Infinity, 400)).toBeNull();
    expect(boundingViewbox(91, 0, 400)).toBeNull();
    expect(boundingViewbox(0, 181, 400)).toBeNull();
    expect(boundingViewbox(0, 0, 0)).toBeNull();
    expect(boundingViewbox(0, 0, -5)).toBeNull();
  });
});

describe('scopeResults', () => {
  const toledo = hit('Toledo, Castilla-La Mancha, España', 39.8628, -4.0273);
  const retiro = hit('Parque del Retiro, Madrid, España', 40.4153, -3.6844);
  const barcelona = hit('Sagrada Familia, Barcelona, España', 41.4036, 2.1744);
  const lima = hit('Retiro, Lima, Perú', -12.04, -77.03);

  it('keeps places within 400 km, drops the rest, counts what it dropped', () => {
    const r = scopeResults([retiro, toledo, barcelona, lima], MADRID, 'Madrid');
    expect(r.results.map((x) => x.display_name.split(',')[0])).toEqual(['Parque del Retiro', 'Toledo']);
    expect(r.removed).toBe(2);
  });

  it('labels places beyond 30 km with their distance and leaves near ones untouched', () => {
    const r = scopeResults([retiro, toledo], MADRID, 'Madrid');
    expect(r.results[0]!.display_name).toBe('Parque del Retiro, Madrid, España');
    expect(r.results[1]!.display_name).toMatch(/^Toledo, Castilla-La Mancha, España · 6\d km from Madrid$/);
  });

  it('the 400 km boundary is inclusive below and exclusive above', () => {
    const at = (km: number) => hit('X', MADRID.lat + km / 111.195, MADRID.lng);
    expect(scopeResults([at(399)], MADRID, 'Madrid').results).toHaveLength(1);
    expect(scopeResults([at(401)], MADRID, 'Madrid').results).toHaveLength(0);
  });

  it('a place exactly at the centre needs no label', () => {
    const r = scopeResults([hit('Puerta del Sol, Madrid', MADRID.lat, MADRID.lng)], MADRID, 'Madrid');
    expect(r.results[0]!.display_name).toBe('Puerta del Sol, Madrid');
  });

  it('zero results stay zero and nothing was removed', () => {
    expect(scopeResults([], MADRID, 'Madrid')).toEqual({ results: [], removed: 0 });
  });

  it('drops rows with unusable coordinates without counting them as out of range', () => {
    const r = scopeResults([hit('Bad', NaN, 1), { lat: 'x', lon: 'y', display_name: 'Worse' }, retiro], MADRID, 'Madrid');
    expect(r.results).toHaveLength(1);
    expect(r.removed).toBe(0);
  });

  it('works across the antimeridian', () => {
    const suva = { lat: -18.14, lng: 178.44 };
    const taveuni = hit('Taveuni, Fiji', -16.85, -179.97);
    expect(scopeResults([taveuni], suva, 'Suva').results).toHaveLength(1);
  });

  it('uses a neutral city name when none is given', () => {
    const r = scopeResults([toledo], MADRID, '');
    expect(r.results[0]!.display_name).toMatch(/km from the city$/);
  });
});

describe('distanceNotice', () => {
  it('names the city and the cap', () => {
    expect(distanceNotice('Madrid')).toBe('Only places within 400 km of Madrid are shown');
    expect(distanceNotice('')).toBe('Only places within 400 km of this city are shown');
  });
});

describe('scopedSearch', () => {
  const retiro = hit('Parque del Retiro, Madrid, España', 40.4153, -3.6844);
  const far = hit('Retiro, Lima, Perú', -12.04, -77.03);

  it('with a centre: sends a bounded viewbox, no country restriction, filters and explains', async () => {
    const fetcher = vi.fn(async () => [retiro, far]);
    const out = await scopedSearch('Retiro', { center: MADRID, cityName: 'Madrid', countrycodes: ['ES'] }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [q, opts] = fetcher.mock.calls[0] as unknown as [string, { viewbox?: string; bounded?: boolean; countrycodes?: string }];
    expect(q).toBe('Retiro');
    expect(opts.bounded).toBe(true);
    expect(opts.viewbox).toMatch(/^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/);
    expect(opts.countrycodes).toBeUndefined();
    expect(out.results).toEqual([retiro]);
    expect(out.notice).toBe('Only places within 400 km of Madrid are shown');
  });

  it('with a centre but a box that cannot be drawn: no viewbox, the distance filter still applies', async () => {
    const fetcher = vi.fn(async () => [hit('Taveuni, Fiji', -16.85, -179.97), hit('Honolulu, USA', 21.3, -157.8)]);
    const out = await scopedSearch('x', { center: { lat: -18.14, lng: 179.9 }, cityName: 'Suva', countrycodes: [] }, fetcher);
    const opts = (fetcher.mock.calls[0] as unknown as [string, { viewbox?: string; bounded?: boolean }])[1];
    expect(opts.viewbox).toBeUndefined();
    expect(opts.bounded).toBeUndefined();
    expect(out.results.map((r) => r.display_name)).toEqual([expect.stringMatching(/^Taveuni, Fiji · \d+ km from Suva$/)]);
    expect(out.notice).toContain('400 km of Suva');
  });

  it('no notice when the filter removed nothing', async () => {
    const out = await scopedSearch('Retiro', { center: MADRID, cityName: 'Madrid', countrycodes: [] }, async () => [retiro]);
    expect(out.notice).toBeUndefined();
  });

  it('with the server already bounding the box and nothing left, an empty answer has no notice', async () => {
    const out = await scopedSearch('zzz', { center: MADRID, cityName: 'Madrid', countrycodes: [] }, async () => []);
    expect(out).toEqual({ results: [] });
  });

  it('without a centre: restricts to the trip countries (lower-case, comma separated) and does not filter by distance', async () => {
    const fetcher = vi.fn(async () => [retiro, far]);
    const out = await scopedSearch('Retiro', { center: null, cityName: 'Madrid', countrycodes: ['ES', 'PT'] }, fetcher);
    const opts = (fetcher.mock.calls[0] as unknown as [string, { countrycodes?: string; viewbox?: string; bounded?: boolean }])[1];
    expect(opts.countrycodes).toBe('es,pt');
    expect(opts.viewbox).toBeUndefined();
    expect(opts.bounded).toBeUndefined();
    expect(out.results).toEqual([retiro, far]);
    expect(out.notice).toBeUndefined();
  });

  it('without a centre and without countries: no restriction at all and no notice', async () => {
    const fetcher = vi.fn(async () => [far]);
    const out = await scopedSearch('Retiro', { center: null, cityName: '', countrycodes: [] }, fetcher);
    expect(fetcher.mock.calls[0]).toEqual(['Retiro', {}]);
    expect(out).toEqual({ results: [far] });
  });

  it('a country-restricted search with no hit says where it looked', async () => {
    const out = await scopedSearch('zzz', { center: null, cityName: '', countrycodes: ['ES', 'PT'] }, async () => []);
    expect(out.results).toEqual([]);
    expect(out.notice).toBe('Only searching in Spain and Portugal');
  });

  it('lets a failure through (the caller shows the error state)', async () => {
    await expect(scopedSearch('x', { center: null, cityName: '', countrycodes: [] }, async () => { throw new Error('down'); })).rejects.toThrow('down');
  });
});
