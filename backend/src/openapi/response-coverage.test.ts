// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { PROBLEM_CONTENT_TYPE } from '../http/problem';
import { buildOpenApiDocument, routeProblems, routeSuccesses, successBody } from './document';
import { ROUTES, type RouteDoc } from './registry';

// Ficha 08: every route of the API document says what its success carries and how it fails. A route added to the
// registry without them fails here, with the line to write. The bodies are checked against real answers by every
// route test (test-utils/response-contract.ts).

type Json = Record<string, unknown>;

const HOW_TO =
  'add `response: R.envelope(R.YourSchema)` to its entry in backend/src/openapi/registry.ts, with the schema in ' +
  'backend/src/validation/responses.ts (`R.MessageResponse` for `{ success, message }`, `R.AckResponse` for `{ success }`, ' +
  '`R.pagedEnvelope(...)` for a list that pages); a success with its own body takes `body` in `ok`';

/** The routes whose JSON successes have no schema, as the message a route author reads. */
function routesWithoutSuccessSchema(routes: readonly RouteDoc[]): string[] {
  return routes.flatMap((route) =>
    routeSuccesses(route)
      .filter((ok) => (ok.kind === 'json' || ok.kind === 'download') && successBody(route, ok) === undefined)
      .map((ok) => `${route.method.toUpperCase()} ${route.path} ${ok.status}: ${HOW_TO}`),
  );
}

/**
 * The routes with no client error a caller can act on: every route has the shared 429 rate_limited, 500 and 503, so
 * those do not count.
 */
function routesWithoutProblems(routes: readonly RouteDoc[]): string[] {
  return routes
    .filter((route) => [...routeProblems(route).keys()].filter((s) => s >= 400 && s < 500 && s !== 429).length === 0)
    .map((route) => `${route.method.toUpperCase()} ${route.path}: no 4xx problem; list its codes in \`problems\` in backend/src/openapi/registry.ts`);
}

describe('every route documents its success body and its errors (ficha 08)', () => {
  it('every JSON success of every route has a schema', () => {
    expect(routesWithoutSuccessSchema(ROUTES)).toEqual([]);
  });

  it('every route has problem+json errors of its own kind', () => {
    expect(routesWithoutProblems(ROUTES)).toEqual([]);
  });

  it('the checks see a route added without them, and say what to write', () => {
    const bare: RouteDoc = { method: 'get', path: '/api/new-thing', summary: 'A new thing.', tag: 'Trips', auth: 'none' };
    expect(routesWithoutSuccessSchema([bare])).toEqual([`GET /api/new-thing 200: ${HOW_TO}`]);
    // auth none, no body, no id: only the shared 429/500/503, nothing a client can act on.
    expect(routesWithoutProblems([bare])).toEqual([
      'GET /api/new-thing: no 4xx problem; list its codes in `problems` in backend/src/openapi/registry.ts',
    ]);
  });

  it('in the document, every operation has a 2xx with its own schema and problem+json errors', () => {
    const doc = buildOpenApiDocument();
    const missing: string[] = [];
    for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, Json>>)) {
      for (const [method, op] of Object.entries(item)) {
        const responses = op.responses as Record<string, Json>;
        const ok = Object.entries(responses).filter(([s]) => /^2\d\d$/.test(s));
        if (ok.length === 0) missing.push(`${method} ${path}: no 2xx`);
        for (const [status, res] of ok) {
          const json = (res.content as Record<string, { schema: Json }> | undefined)?.['application/json'];
          if (json && (json.schema.$ref === '#/components/schemas/Envelope' || Object.keys(json.schema).length <= 1 && json.schema.type === 'object')) {
            missing.push(`${method} ${path} ${status}: generic body`);
          }
        }
        const errors = Object.entries(responses).filter(([s]) => /^4\d\d$/.test(s));
        if (errors.length === 0 || responses.default === undefined) missing.push(`${method} ${path}: no 4xx or no default`);
        for (const [status, res] of errors) {
          if (typeof res.$ref === 'string') continue;
          if (!(res.content as Json | undefined)?.[PROBLEM_CONTENT_TYPE]) missing.push(`${method} ${path} ${status}: not problem+json`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('every operation counts: the share of operations with their own success schema is 100%', () => {
    const json = ROUTES.filter((r) => routeSuccesses(r).some((ok) => ok.kind === 'json' || ok.kind === 'download'));
    const described = json.filter((r) => routeSuccesses(r).every((ok) => (ok.kind !== 'json' && ok.kind !== 'download') || successBody(r, ok) !== undefined));
    expect(json.length).toBeGreaterThan(80);
    expect(described.length).toBe(json.length);
  });
});
