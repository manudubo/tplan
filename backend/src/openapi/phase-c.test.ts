import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument, renderOpenApiDocument, routeProblems, routeSuccesses } from './document';
import { ROUTES } from './registry';

// BE-08 phase C (roadmap ficha 08, docs/api/fase-c-inventario.md): the document after phase C is built now from the
// same registry, so the phase C commit only switches the default. These tests keep it valid while routes change: it is
// the `on` side of API_STATUS_V2 and nothing else, and today's document (compat) is unchanged by the option.

type Json = Record<string, unknown>;
const compat = buildOpenApiDocument() as Json;
const phaseC = buildOpenApiDocument(ROUTES, { phase: 'c' }) as Json;
const text = JSON.stringify(phaseC);

function resolveRef(ref: string): unknown {
  return ref
    .slice(2)
    .split('/')
    .reduce<unknown>((node, key) => (node as Json | undefined)?.[key], phaseC);
}

const paths = (d: Json) => d.paths as Record<string, Record<string, Json>>;
const responses = (d: Json, method: string, path: string) => paths(d)[path]![method]!.responses as Record<string, Json>;
const reorder = ROUTES.find((r) => r.path.endsWith('/activities/reorder'))!;

describe('the phase C document (BE-08)', () => {
  it('is the compat document by default: the option changes nothing today', () => {
    expect(renderOpenApiDocument({ phase: 'compat' })).toBe(renderOpenApiDocument());
  });

  it('is OpenAPI 3.1 and every $ref resolves', () => {
    expect(phaseC.openapi).toBe('3.1.0');
    const refs = [...text.matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(100);
    for (const ref of new Set(refs)) expect(resolveRef(ref), ref).toBeDefined();
  });

  it('names no side of the flag: no x-api-status-v2 and no API_STATUS_V2', () => {
    expect(text).not.toContain('x-api-status-v2');
    expect(text).not.toContain('API_STATUS_V2');
  });

  it('keeps every operation of today, with the same operation ids', () => {
    const ids = (d: Json) =>
      Object.entries(paths(d))
        .flatMap(([path, item]) => Object.entries(item).map(([method, op]) => `${method} ${path} ${String(op.operationId)}`))
        .sort();
    expect(ids(phaseC)).toEqual(ids(compat));
  });

  it('is exactly the `on` side of each route: its codes and successes, none of the `off` side', () => {
    for (const route of ROUTES) {
      const entry = `${route.method} ${route.path}`;
      const want = new Map<number, string[]>();
      for (const [status, codes] of routeProblems(route)) {
        const on = [...codes].filter(([, side]) => side !== 'off').map(([code]) => code).sort();
        if (on.length > 0) want.set(status, on);
      }
      const have = new Map([...routeProblems(route, 'c')].map(([status, codes]) => [status, [...codes.keys()].sort()]));
      expect(have, entry).toEqual(want);
      for (const codes of routeProblems(route, 'c').values()) expect([...codes.values()].every((s) => s === 'both'), entry).toBe(true);
      const ok = routeSuccesses(route, 'c');
      expect(ok.some((s) => s.statusV2 === 'off'), entry).toBe(false);
      expect(ok.length, entry).toBe(routeSuccesses(route).filter((s) => s.statusV2 !== 'off').length);
    }
  });

  it('a stale If-Match is 412 stale_trip, never 409', () => {
    for (const route of ROUTES.filter((r) => r.ifMatch !== undefined)) {
      const codes = routeProblems(route, 'c');
      expect(codes.get(412)?.has('stale_trip'), route.path).toBe(true);
      expect(codes.get(409)?.has('stale_trip') ?? false, route.path).toBe(false);
    }
  });

  it('reorder answers 409 ordering_mismatch and 422 invalid_order, and its 400 no longer names invalid_order', () => {
    const r = responses(phaseC, 'post', reorder.path);
    expect(String(r['409']!.description)).toContain('ordering_mismatch');
    expect(String(r['422']!.description)).toContain('invalid_order');
    expect(String(r['400']!.description)).not.toContain('invalid_order');
  });

  it('GET /api/users/me has no 201: the provisioned row is a 200 too', () => {
    expect(Object.keys(responses(compat, 'get', '/api/users/me'))).toContain('201');
    expect(Object.keys(responses(phaseC, 'get', '/api/users/me'))).not.toContain('201');
  });

  it('the paginated lists document their 422 validation_error', () => {
    for (const path of ['/api/trips', '/api/trips/shared']) {
      expect(String(responses(phaseC, 'get', path)['422']!.description), path).toContain('validation_error');
    }
  });
});
