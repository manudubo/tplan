// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { deepStrict, responseViolations, routeFor, type Answer } from './response-contract';

// Ficha 08: the checker that call() and the adversarial harness run on every answer. If it stopped seeing a wrong
// body, an undocumented status or an undocumented problem code, the whole suite would pass vacuously: these pin it.

const JSON_HEADERS = new Headers({ 'content-type': 'application/json' });
const answer = (a: Partial<Answer> & Pick<Answer, 'method' | 'path' | 'status' | 'body'>): Answer => ({ headers: JSON_HEADERS, env: {}, ...a });

const destination = {
  id: 3,
  version: 1,
  trip_id: 1,
  city_name: 'Kyoto',
  country: 'Japan',
  start_date: null,
  end_date: null,
  lat: '35.0116000',
  lng: null,
  zoom_level: 12,
  order_index: 0,
  created_at: '2026-12-17T10:00:00.000Z',
};

describe('routeFor', () => {
  it('prefers the literal segment over a parameter', () => {
    expect(routeFor('GET', '/api/trips/invitations')?.path).toBe('/api/trips/invitations');
    expect(routeFor('GET', '/api/trips/12')?.path).toBe('/api/trips/{tripId}');
    expect(routeFor('GET', '/api/trips/12?limit=2')?.path).toBe('/api/trips/{tripId}');
    expect(routeFor('GET', '/api/no-such-route')).toBeUndefined();
  });
});

describe('success bodies', () => {
  it('accepts a body its schema describes', () => {
    expect(responseViolations(answer({ method: 'GET', path: '/api/trips/1/destinations', status: 200, body: { success: true, data: [destination] } }))).toEqual([]);
  });

  it('refuses a field the schema does not name, at any depth', () => {
    const [v] = responseViolations(
      answer({ method: 'GET', path: '/api/trips/1/destinations', status: 200, body: { success: true, data: [{ ...destination, secret: 1 }] } }),
    );
    expect(v).toMatch(/data\.0: Unrecognized key\(s\) in object: 'secret'/);
    expect(v).toMatch(/registry\.ts/);
  });

  it('refuses a missing field and a wrong type', () => {
    const { city_name: _gone, ...rest } = destination;
    const [v] = responseViolations(answer({ method: 'GET', path: '/api/trips/1/destinations', status: 200, body: { success: true, data: [{ ...rest, lat: 35 }] } }));
    expect(v).toMatch(/data\.0\.city_name: Required/);
    expect(v).toMatch(/data\.0\.lat/);
  });

  it('refuses a success status the registry does not list', () => {
    const [v] = responseViolations(answer({ method: 'DELETE', path: '/api/trips/1', status: 202, body: { success: true, message: 'x' } }));
    expect(v).toMatch(/202 is not a documented success of DELETE \/api\/trips\/\{tripId\}/);
  });

  it('knows which side of API_STATUS_V2 gives an answer (GET /users/me 201 is the old side only)', () => {
    const me = { method: 'GET', path: '/api/users/me', status: 201, body: {} } as const;
    expect(responseViolations(answer({ ...me, env: { API_STATUS_V2: 'true' } })).join()).toMatch(/only without API_STATUS_V2/);
  });

  it('does not read a body that is not JSON', () => {
    expect(responseViolations(answer({ method: 'GET', path: '/api/trips/1/cover', status: 200, headers: new Headers({ 'content-type': 'image/webp' }), body: { raw: 'x' } }))).toEqual([]);
  });
});

describe('problem codes', () => {
  it('accepts a documented code, shared or of the route', () => {
    expect(responseViolations(answer({ method: 'GET', path: '/api/trips/1', status: 404, body: { code: 'not_found' } }))).toEqual([]);
    expect(responseViolations(answer({ method: 'GET', path: '/api/geocode', status: 429, body: { code: 'geocoder_busy' } }))).toEqual([]);
  });

  it('refuses an undocumented code and says what to add', () => {
    const [v] = responseViolations(answer({ method: 'GET', path: '/api/trips/1', status: 418, body: { code: 'teapot' } }));
    expect(v).toContain("add `problems: { 418: ['teapot'] }` to its entry in backend/src/openapi/registry.ts");
  });

  it('checks the side of API_STATUS_V2: a stale If-Match is 409 without it and 412 with it', () => {
    const write = { method: 'PATCH', path: '/api/trips/1/destinations/2', body: { code: 'stale_trip' } } as const;
    expect(responseViolations(answer({ ...write, status: 409 }))).toEqual([]);
    expect(responseViolations(answer({ ...write, status: 412, env: { API_STATUS_V2: 'true' } }))).toEqual([]);
    expect(responseViolations(answer({ ...write, status: 409, env: { API_STATUS_V2: 'true' } })).join()).toMatch(/only without API_STATUS_V2/);
    expect(responseViolations(answer({ ...write, status: 412 })).join()).toMatch(/only with API_STATUS_V2/);
  });
});

describe('deepStrict', () => {
  it('makes nested objects strict through arrays, nullables, optionals and unions', () => {
    const s = deepStrict(z.object({ a: z.array(z.object({ b: z.object({ c: z.number() }).nullable().optional() })), u: z.union([z.object({ x: z.literal(1) }), z.object({ y: z.literal(2) })]) }));
    expect(s.safeParse({ a: [{ b: { c: 1 } }], u: { x: 1 } }).success).toBe(true);
    expect(s.safeParse({ a: [{ b: { c: 1, d: 2 } }], u: { x: 1 } }).success).toBe(false);
    expect(s.safeParse({ a: [{ b: null }], u: { x: 1, y: 2 } }).success).toBe(false);
  });
});
