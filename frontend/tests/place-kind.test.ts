// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { placeKind } from '@/modules/placeKind';
import { hitToPlace } from '@/pages/trip-edit/model';

describe('placeKind', () => {
  it('maps the common OSM tags', () => {
    expect(placeKind('railway', 'station')).toBe('station');
    expect(placeKind('public_transport', 'station')).toBe('station');
    expect(placeKind('amenity', 'place_of_worship')).toBe('worship');
    expect(placeKind('tourism', 'museum')).toBe('museum');
    expect(placeKind('leisure', 'garden')).toBe('park');
    expect(placeKind('historic', 'castle')).toBe('castle');
    expect(placeKind('historic', 'monument')).toBe('attraction');
    expect(placeKind('tourism', 'hotel')).toBe('lodging');
    expect(placeKind('amenity', 'restaurant')).toBe('food');
    expect(placeKind('amenity', 'marketplace')).toBe('market');
    expect(placeKind('place', 'city')).toBe('town');
    expect(placeKind('place', 'neighbourhood')).toBe('area');
  });
  it('names nothing it does not know (a wrong word is worse than none)', () => {
    expect(placeKind('amenity', 'bench')).toBeNull();
    expect(placeKind('tourism', 'information')).toBeNull();
    expect(placeKind(undefined, 'station')).toBeNull();
    expect(placeKind('railway', undefined)).toBeNull();
  });
  it('hitToPlace reads category (our proxy) or class (Nominatim json in the demo build)', () => {
    expect(hitToPlace({ lat: '1', lon: '2', display_name: 'A, B', category: 'railway', type: 'station' })?.kind).toBe('station');
    expect(hitToPlace({ lat: '1', lon: '2', display_name: 'A, B', class: 'tourism', type: 'museum' })?.kind).toBe('museum');
    expect(hitToPlace({ lat: '1', lon: '2', display_name: 'A, B' })).not.toHaveProperty('kind');
  });
});
