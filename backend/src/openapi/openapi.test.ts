import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import app from '../index';
import { PROBLEM_CONTENT_TYPE, PROBLEM_MEMBERS } from '../http/problem';
import { testEnv } from '../test-utils/db';
import { buildOpenApiDocument, pathParams, renderOpenApiDocument } from './document';
import { EXCLUDED, EXCLUDED_ALL, ROUTES, type RouteDoc } from './registry';

// BE-08 (audit 2026-12-12, 07-backend-api.md, Propuestas 3): the OpenAPI document is generated from the code, and these
// tests keep it honest. Regenerate with `npm run openapi --workspace=backend` (docs/api/README.md).

const ROOT = resolve(__dirname, '../../..');
const OPENAPI_FILE = resolve(ROOT, 'docs/api/openapi.json');

type Json = Record<string, unknown>;

/** Hono's `/a/:id` as OpenAPI's `/a/{id}`. */
const openApiPath = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

/** The method+path pairs the app answers, from Hono's own route table. */
function mountedRoutes(): { handlers: Set<string>; all: Set<string> } {
  const routes = app.routes;
  const specific = new Set(routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method.toLowerCase()} ${openApiPath(r.path)}`));
  const specificPaths = new Set(routes.filter((r) => r.method !== 'ALL').map((r) => r.path));
  // `use()` registers its middleware as ALL too: an ALL entry is a handler only when no other method serves its path
  // and it is not a wildcard (`/api/*`).
  const all = new Set(routes.filter((r) => r.method === 'ALL' && !r.path.endsWith('*') && !specificPaths.has(r.path)).map((r) => r.path));
  return { handlers: specific, all };
}

const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

describe('docs/api/openapi.json (BE-08)', () => {
  it('is what the code generates: run `npm run openapi --workspace=backend` and commit it when this fails', () => {
    const committed = readFileSync(OPENAPI_FILE, 'utf8');
    expect(committed === renderOpenApiDocument(), 'docs/api/openapi.json is stale: npm run openapi --workspace=backend').toBe(true);
  });
});

describe('the route registry covers the app (BE-08)', () => {
  const { handlers, all } = mountedRoutes();
  const documented = new Set(ROUTES.map(key));
  const excluded = new Set(EXCLUDED.map(key));

  it('lists every mounted route, or excludes it with a reason', () => {
    const missing = [...handlers].filter((r) => !documented.has(r) && !excluded.has(r)).sort();
    expect(missing, 'add these to backend/src/openapi/registry.ts (ROUTES or EXCLUDED)').toEqual([]);
    const missingAll = [...all].filter((path) => !EXCLUDED_ALL.some((e) => e.path === path)).sort();
    expect(missingAll, 'routes mounted with all(): add them to EXCLUDED_ALL or serve one method each').toEqual([]);
  });

  it('documents no route the app does not serve', () => {
    const stale = [...documented, ...excluded].filter((r) => !handlers.has(r)).sort();
    expect(stale).toEqual([]);
    expect(EXCLUDED_ALL.filter((e) => !all.has(e.path))).toEqual([]);
  });

  it('documents each route once, and gives every exclusion a reason', () => {
    expect(documented.size).toBe(ROUTES.length);
    expect(new Set([...documented].filter((r) => excluded.has(r)))).toEqual(new Set());
    for (const e of [...EXCLUDED, ...EXCLUDED_ALL]) expect(e.reason.length).toBeGreaterThan(10);
  });

  it('the check itself sees a route that is missing from the registry', () => {
    // Guard on the guard: an app.routes shape change must not make the coverage test pass vacuously.
    expect(handlers.has('get /api/trips/{tripId}')).toBe(true);
    expect(handlers.has('delete /api/users/me/passkeys/{credentialId}')).toBe(true);
    expect(all.has('/internal/signup-gate')).toBe(true);
    expect(handlers.size).toBeGreaterThan(80);
  });
});

describe('If-Match in the registry agrees with contracts/api-preconditions.json (BE-08, QA-01)', () => {
  const contract = JSON.parse(readFileSync(resolve(ROOT, 'contracts/api-preconditions.json'), 'utf8')) as {
    writes: Array<{ method: string; path: string; policy: string; etag?: boolean }>;
  };

  /** `/trips/{trip}/budget/rates/USD` matches `/api/trips/{tripId}/budget/rates/{currency}`: a parameter matches any segment. */
  function entryFor(write: { method: string; path: string }): RouteDoc | undefined {
    const want = `/api${write.path}`.split('/');
    return ROUTES.find((r) => {
      if (r.method !== write.method.toLowerCase()) return false;
      const have = r.path.split('/');
      return have.length === want.length && have.every((seg, i) => seg.startsWith('{') || seg === want[i]);
    });
  }

  it('every write of the contract has its policy and ETag in the registry', () => {
    for (const write of contract.writes) {
      const entry = entryFor(write);
      expect(entry, `${write.method} ${write.path}`).toBeDefined();
      expect({ policy: entry?.ifMatch, etag: entry?.etag === true }, `${write.method} ${write.path}`).toEqual({
        policy: write.policy,
        etag: write.etag === true,
      });
    }
  });

  it('the registry names no If-Match policy the contract does not', () => {
    const inContract = new Set(contract.writes.map((w) => entryFor(w)).filter((e): e is RouteDoc => e !== undefined));
    expect(ROUTES.filter((r) => (r.ifMatch !== undefined || r.etag) && !inContract.has(r)).map(key)).toEqual([]);
  });
});

describe('the generated document is well formed (BE-08)', () => {
  const doc = buildOpenApiDocument();
  const text = JSON.stringify(doc);

  function resolveRef(ref: string): unknown {
    expect(ref.startsWith('#/')).toBe(true);
    return ref
      .slice(2)
      .split('/')
      .reduce<unknown>((node, part) => (node as Json | undefined)?.[part], doc);
  }

  it('is OpenAPI 3.1 and every $ref resolves', () => {
    expect(doc.openapi).toBe('3.1.0');
    const refs = [...text.matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(100);
    for (const ref of new Set(refs)) expect(resolveRef(ref), ref).toBeDefined();
  });

  it('uses JSON Schema 2020-12 forms only: no boolean exclusiveMinimum, no tuple items', () => {
    expect(text).not.toMatch(/"exclusive(Minimum|Maximum)":(true|false)/);
    expect(text).not.toMatch(/"items":\[/);
    expect(text).not.toContain('"$schema"');
  });

  it('declares every path parameter, and has unique operation ids', () => {
    const ids = new Set<string>();
    for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, Json>>)) {
      for (const [method, op] of Object.entries(item)) {
        const declared = ((op.parameters ?? []) as Json[]).filter((p) => p.in === 'path').map((p) => p.name);
        expect(declared, `${method} ${path}`).toEqual(pathParams(path));
        expect(ids.has(op.operationId as string), op.operationId as string).toBe(false);
        ids.add(op.operationId as string);
      }
    }
    expect(ids.size).toBe(ROUTES.length);
  });

  it('every error answer is a problem, and a 422 is a validation problem with issues', () => {
    for (const [path, item] of Object.entries(doc.paths as Record<string, Record<string, Json>>)) {
      for (const [method, op] of Object.entries(item)) {
        for (const [status, response] of Object.entries(op.responses as Record<string, Json>)) {
          if (status !== 'default' && Number(status) < 400) continue;
          const resolved = (typeof response.$ref === 'string' ? resolveRef(response.$ref) : response) as Json;
          const content = resolved.content as Record<string, { schema: { $ref: string } }>;
          expect(Object.keys(content), `${method} ${path} ${status}`).toEqual([PROBLEM_CONTENT_TYPE]);
          const schema = content[PROBLEM_CONTENT_TYPE]!.schema.$ref;
          expect(schema, `${method} ${path} ${status}`).toBe(status === '422' ? '#/components/schemas/ValidationProblem' : '#/components/schemas/Problem');
        }
      }
    }
  });

  it('the Problem schema requires the members every problem carries', () => {
    const problem = (doc.components as { schemas: Record<string, Json> }).schemas.Problem!;
    expect(problem.required).toEqual([...PROBLEM_MEMBERS]);
  });

  it('a route with a JSON body documents it from its zod schema', () => {
    const patch = (doc.paths as Record<string, Record<string, Json>>)['/api/trips/{tripId}/destinations/{destId}']!.patch!;
    const schema = ((patch.requestBody as Json).content as Record<string, { schema: Json }>)['application/json']!.schema;
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false, properties: { city_name: { type: 'string', maxLength: 255 } } });
  });
});

describe('GET /api/openapi.json (BE-08)', () => {
  it('serves the generated document in development', async () => {
    const res = await app.request('/api/openapi.json', {}, testEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual(buildOpenApiDocument());
  });

  it('is the same 404 as an unknown route anywhere else', async () => {
    for (const ENVIRONMENT of ['production', '', 'develop']) {
      const env = { ...testEnv(), ENVIRONMENT };
      const res = await app.request('/api/openapi.json', {}, env);
      const unknown = await app.request('/api/no-such-route', {}, env);
      expect(res.status, ENVIRONMENT).toBe(404);
      expect(res.headers.get('content-type')).toBe(unknown.headers.get('content-type'));
      expect(await res.json()).toEqual(await unknown.json());
    }
  });
});

describe('BE-08 point 9: the action routes keep their names (docs/api/status-codes-transition.md)', () => {
  // Decided not to rename them: they are actions, documented as such, and moving them would change every client for
  // nothing the user sees. A rename must come with a change of that decision in the document, which names each one.
  const ACTIONS: Array<[route: string, inDoc: string]> = [
    ['post /api/trips/{tripId}/share/revoke', 'POST /trips/{id}/share/revoke'],
    ['post /api/trips/{tripId}/destinations/{destId}/days/{dayId}/activities/reorder', 'POST .../activities/reorder'],
    ['post /api/trips/{tripId}/destinations/{destId}/days/{dayId}/activities/{actId}/move', 'POST .../activities/{actId}/move'],
    ['post /api/trips/{tripId}/calendar/reset', 'POST /trips/{id}/calendar/reset'],
    ['post /api/trips/{tripId}/transfer', 'POST /trips/{id}/transfer'],
    ['post /api/trips/transfers/{tripId}/accept', 'POST /trips/transfers/{id}/accept|decline'],
    ['post /api/trips/transfers/{tripId}/decline', 'POST /trips/transfers/{id}/accept|decline'],
  ];
  const doc = readFileSync(resolve(ROOT, 'docs/api/status-codes-transition.md'), 'utf8');

  it.each(ACTIONS)('%s is still served, and the decision names it', (route, inDoc) => {
    expect(ROUTES.map(key)).toContain(route);
    expect(doc).toContain(inDoc);
  });
});
