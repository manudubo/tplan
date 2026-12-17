/**
 * Builds the OpenAPI 3.1 document of the public API from the route registry and the zod schemas the routes validate
 * with (BE-08, docs/api/README.md). Pure: same code in, same JSON out, so docs/api/openapi.json can be compared with it.
 */
import { ZodType, type ZodTypeAny } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import { PROBLEM_CONTENT_TYPE, PROBLEM_MEMBERS, PROBLEM_TYPE_BASE } from '../http/problem';
import * as Responses from '../validation/responses';
import { ROUTES, type RouteDoc, type StatusV2Side, type SuccessDoc } from './registry';

type Json = Record<string, unknown>;

export const OPENAPI_VERSION = '3.1.0';

/**
 * BE-08 phases (docs/api/status-codes-transition.md). compat: the document of today, with both sides of API_STATUS_V2
 * (each answer that only one side gives says which, also as `x-api-status-v2`). c: the document after phase C, where
 * the flag is gone and its new answers are the only ones; built now so the fase C commit only switches the default
 * (docs/api/fase-c-inventario.md), and tested so it stays valid while routes change.
 */
export type DocumentPhase = 'compat' | 'c';
export interface DocumentOptions {
  phase?: DocumentPhase;
}

/**
 * JSON Schema of a request body. Draft 7 output: numeric `exclusiveMinimum` and no tuple `items`, which is also valid
 * JSON Schema 2020-12, the dialect of OpenAPI 3.1. Inlined (no $ref), without `$schema`.
 */
export function bodySchema(schema: ZodTypeAny): Json {
  const out = zodToJsonSchema(schema, { target: 'jsonSchema7', $refStrategy: 'none' }) as Json;
  delete out.$schema;
  return out;
}

/**
 * The named success schemas (validation/responses.ts) become components and are referenced, not inlined: the trip
 * rows would otherwise be repeated in every operation. Every exported zod schema of that module is a candidate; only
 * the ones an operation reaches end up in the document.
 */
const NAMED_RESPONSES = new Map<unknown, string>(
  (Object.entries(Responses) as Array<[string, unknown]>)
    .filter((entry): entry is [string, ZodTypeAny] => entry[1] instanceof ZodType)
    .map(([name, schema]) => [schema._def, name]),
);

/**
 * JSON Schema of a success body. Named schemas are `$ref`s to components/schemas. Objects leave `additionalProperties`
 * unsaid, so a field added later does not break a strict client; the route tests are the ones that check, strictly,
 * that the server sends no field the schema does not name (test-utils/response-contract.ts).
 */
export function responseSchema(schema: ZodTypeAny, refs: Set<string> = new Set(), asComponent = false): Json {
  const out = zodToJsonSchema(schema, {
    target: 'jsonSchema7',
    $refStrategy: 'none',
    removeAdditionalStrategy: 'strict',
    allowedAdditionalProperties: undefined,
    override: (def, r) => {
      const name = NAMED_RESPONSES.get(def);
      if (name === undefined || (asComponent && r.currentPath.length <= 1)) return ignoreOverride;
      refs.add(name);
      return { $ref: `#/components/schemas/${name}` };
    },
  }) as Json;
  delete out.$schema;
  return out;
}

/** The components the operations reach, and the ones those reach, by name. */
function responseComponents(reached: Set<string>): Record<string, Json> {
  const byName = new Map([...NAMED_RESPONSES].map(([def, name]) => [name, def]));
  const out: Record<string, Json> = {};
  const queue = [...reached];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (out[name] !== undefined) continue;
    const schema = (Responses as Record<string, unknown>)[name] as ZodTypeAny;
    if (schema?._def !== byName.get(name)) throw new Error(`responses.ts: ${name} is not a schema`);
    const more = new Set<string>();
    out[name] = responseSchema(schema, more, true);
    for (const n of more) if (out[n] === undefined) queue.push(n);
  }
  return Object.fromEntries(Object.keys(out).sort().map((name) => [name, out[name]!]));
}

const PROBLEM_SCHEMA: Json = {
  type: 'object',
  description:
    'RFC 9457 problem details plus the members the frontend reads today (code, success, error). ' +
    '`type` is the code as a tag: URI; `instance` is only present where it names the row the problem is about.',
  required: [...PROBLEM_MEMBERS],
  properties: {
    type: { type: 'string', format: 'uri', description: `${PROBLEM_TYPE_BASE}<code with hyphens>` },
    title: { type: 'string', description: 'Fixed per type: the code in words.' },
    status: { type: 'integer', minimum: 400, maximum: 599, description: 'The HTTP status.' },
    detail: { type: 'string' },
    instance: { type: 'string', description: 'The request path (stale_trip, precondition_required, idempotency conflicts).' },
    code: { type: 'string', description: 'Stable machine code (legacy member, phase 0).' },
    success: { const: false, description: 'Legacy member, phase 0.' },
    error: { type: 'string', description: 'Legacy member, phase 0: the code or an English sentence.' },
    retryAfter: { type: 'integer', minimum: 0, description: 'Seconds, the same as the Retry-After header (429).' },
  },
  additionalProperties: true,
};

const ISSUE_SCHEMA: Json = {
  type: 'object',
  required: ['path', 'code', 'message'],
  properties: {
    path: { type: 'string', description: 'Dotted path of the field ("" for the whole body).' },
    code: { type: 'string' },
    message: { type: 'string' },
    params: { type: 'object', additionalProperties: true },
  },
};

const ENVELOPE_SCHEMA: Json = {
  type: 'object',
  description: 'The common shape of a JSON success. Each operation names its own body (validation/responses.ts); this one stays for clients that referenced it.',
  required: ['success'],
  properties: { success: { const: true }, data: {}, message: { type: 'string' } },
};

/** Which side of API_STATUS_V2 answers a code: both, or only one (BE-08). */
export type CodeSide = 'both' | StatusV2Side;

/**
 * The error codes of a route, by status: the ones every route of its kind may answer plus its own, each with the side
 * of API_STATUS_V2 that answers it. Phase c keeps the `on` side as the only one and drops the `off` side.
 */
export function routeProblems(route: RouteDoc, phase: DocumentPhase = 'compat'): Map<number, Map<string, CodeSide>> {
  const out = new Map<number, Map<string, CodeSide>>();
  const addSide = (side: CodeSide, status: number, ...codes: readonly string[]) => {
    if (phase === 'c') {
      if (side === 'off') return;
      side = 'both';
    }
    const map = out.get(status) ?? new Map<string, CodeSide>();
    for (const code of codes) {
      const had = map.get(code);
      map.set(code, had === undefined || had === side ? side : 'both');
    }
    out.set(status, map);
  };
  const add = (status: number, ...codes: string[]) => addSide('both', status, ...codes);
  const params = pathParams(route.path);
  const auth = route.auth ?? 'bearer';

  add(429, 'rate_limited');
  add(500, 'internal_error', 'configuration_error');
  add(503, 'service_unavailable', 'schema_not_migrated');
  if (auth === 'bearer') {
    add(401, 'missing_token', 'invalid_token', 'token_revoked');
    add(403, 'insufficient_scope');
    add(409, 'account_deleting', 'email_conflict');
    if (!route.anyEmail) add(403, 'email_not_verified');
  }
  // A write the database refuses (middleware/errors.ts): a check or type the schema did not catch, a race, a date trigger.
  if (route.method !== 'get' && auth === 'bearer') {
    add(400, 'invalid_input', 'constraint_violation');
    add(409, 'conflict', 'concurrent_update');
    if (route.path.startsWith('/api/trips/{tripId}')) add(422, 'date_conflict');
  }
  if (route.body !== undefined && route.body !== 'image') {
    add(400, 'bad_request');
    add(413, 'payload_too_large');
    add(422, 'validation_error');
  }
  for (const name of params) {
    if (ID_PARAM.test(name)) add(400, 'invalid_id');
  }
  if (params.length > 0 && !params.includes('credentialId')) add(404, 'not_found');
  // A collaborator whose role does not allow a write; reads that only the owner may make list it themselves.
  if (route.path.startsWith('/api/trips/{tripId}') && route.method !== 'get') add(403, 'insufficient_role');
  // Off unless AI_AGENT_ENABLED=true: every /api/agent path is then the 404 of an unknown route.
  if (route.path.startsWith('/api/agent/')) add(404, 'not_found');
  if (route.ifMatch !== undefined) {
    add(400, 'invalid_if_match');
    // Point 7: a stale If-Match is 409 without API_STATUS_V2 and 412 with it, the code the same.
    addSide('off', 409, 'stale_trip');
    addSide('on', 412, 'stale_trip');
    if (route.ifMatch === 'required') add(428, 'precondition_required');
  }
  if (route.idempotent) {
    add(400, 'invalid_idempotency_key');
    add(409, 'idempotency_in_progress');
    add(422, 'idempotency_key_reused');
  }
  for (const [status, codes] of Object.entries(route.problems ?? {})) add(Number(status), ...codes);
  for (const side of ['off', 'on'] as const) {
    for (const [status, codes] of Object.entries(route.problemsV2?.[side] ?? {})) addSide(side, Number(status), ...codes);
  }
  return out;
}

/** The successes of a route in a phase: phase c drops the answers only the old side gives. */
export function routeSuccesses(route: RouteDoc, phase: DocumentPhase = 'compat'): SuccessDoc[] {
  const all = route.ok ?? [{ status: 200, kind: 'json', description: 'Done.' }];
  return all.filter((ok) => phase === 'compat' || ok.statusV2 !== 'off');
}

/** The schema of a success's JSON body, or undefined when it carries none or the registry names none. */
export function successBody(route: RouteDoc, ok: SuccessDoc): ZodTypeAny | undefined {
  if (ok.kind !== 'json' && ok.kind !== 'download') return undefined;
  return ok.body ?? route.response;
}

/** Path ids the routes parse with parseId: a 400 invalid_id when not a positive integer. */
const ID_PARAM = /^(?!credential)[a-z]+Id$/;

export function pathParams(path: string): string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
}

function paramSchema(name: string): Json {
  if (ID_PARAM.test(name)) return { type: 'integer', minimum: 1 };
  if (name === 'slug' || name === 'credentialId') return { type: 'string', format: 'uuid' };
  if (name === 'currency') return { type: 'string', pattern: '^[A-Z]{3}$' };
  if (name === 'file') return { type: 'string', pattern: '^[A-Za-z0-9_-]{43}\\.ics$' };
  return { type: 'string' };
}

const SUCCESS_CONTENT: Record<SuccessDoc['kind'], Json | undefined> = {
  // Only for a route the registry gives no body yet (response-coverage.test.ts fails on it).
  json: { 'application/json': { schema: { $ref: '#/components/schemas/Envelope' } } },
  download: { 'application/json': { schema: { type: 'object' } } },
  calendar: { 'text/calendar': { schema: { type: 'string' } } },
  image: { 'image/webp': { schema: { type: 'string', contentMediaType: 'image/webp' } }, 'image/jpeg': { schema: { type: 'string', contentMediaType: 'image/jpeg' } } },
  empty: undefined,
};

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad request',
  401: 'Not signed in',
  403: 'Forbidden',
  404: 'Not found',
  409: 'Conflict',
  410: 'Gone',
  412: 'Precondition failed',
  413: 'Too large',
  415: 'Unsupported media type',
  422: 'Unprocessable',
  428: 'Precondition required',
  429: 'Too many requests',
  500: 'Server error',
  502: 'Upstream unavailable',
  503: 'Unavailable',
};

const SIDE_TEXT: Record<StatusV2Side, string> = { off: 'without API_STATUS_V2', on: 'with API_STATUS_V2' };

function problemResponse(status: number, codes: readonly string[] | ReadonlyMap<string, CodeSide>): Json {
  const sides: ReadonlyMap<string, CodeSide> = Array.isArray(codes) ? new Map(codes.map((c) => [c, 'both' as const])) : (codes as ReadonlyMap<string, CodeSide>);
  const names = [...sides.keys()].sort();
  const words = names.map((code) => {
    const side = sides.get(code)!;
    return side === 'both' ? code : `${code} (${SIDE_TEXT[side]})`;
  });
  const response: Json = {
    description: `${STATUS_TEXT[status] ?? 'Error'}: ${words.join(', ')}.`,
    content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: `#/components/schemas/${status === 422 ? 'ValidationProblem' : 'Problem'}` } } },
  };
  if (status === 429 || names.includes('idempotency_in_progress')) response.headers = { 'Retry-After': { $ref: '#/components/headers/RetryAfter' } };
  const onlySide = new Set(sides.values());
  if (onlySide.size === 1 && !onlySide.has('both')) response['x-api-status-v2'] = [...onlySide][0];
  return response;
}

/** Answers most routes share word for word: one component each, referenced, instead of the same text 80 times. */
const SHARED_RESPONSES: Record<number, { name: string; codes: readonly string[] }> = {
  401: { name: 'NotSignedIn', codes: ['invalid_token', 'missing_token', 'token_revoked'] },
  429: { name: 'TooManyRequests', codes: ['rate_limited'] },
  500: { name: 'ServerError', codes: ['configuration_error', 'internal_error'] },
  503: { name: 'Unavailable', codes: ['schema_not_migrated', 'service_unavailable'] },
};

function operation(route: RouteDoc, phase: DocumentPhase, refs: Set<string>): Json {
  const auth = route.auth ?? 'bearer';
  const parameters: Json[] = pathParams(route.path).map((name) => ({ name, in: 'path', required: true, schema: paramSchema(name) }));
  for (const q of route.query ?? []) {
    parameters.push({ name: q.name, in: 'query', required: q.required === true, description: q.description, schema: { type: 'string' } });
  }
  for (const h of route.headers ?? []) {
    parameters.push({ name: h.name, in: 'header', required: h.required === true, description: h.description, schema: { type: 'string' } });
  }
  if (route.ifMatch !== undefined) {
    parameters.push({ $ref: route.ifMatch === 'required' ? '#/components/parameters/IfMatchRequired' : '#/components/parameters/IfMatchOptional' });
  }
  if (route.idempotent) parameters.push({ $ref: '#/components/parameters/IdempotencyKey' });

  const op: Json = {
    operationId: `${route.method}${route.path.replace(/^\/api/, '').replace(/[{}]/g, '').replace(/[/-]+(\w)/g, (_, ch: string) => ch.toUpperCase())}`,
    summary: route.summary,
    tags: [route.tag],
  };
  const description: string[] = [];
  if (route.description !== undefined) description.push(route.description);
  if (route.ifMatch === 'honoured') {
    const stale = phase === 'c' ? '412 stale_trip' : '409 stale_trip';
    description.push(`Only the owner writes this row: If-Match is checked when sent (a stale version is ${stale}) but not required, and every write moves the version on.`);
  }
  const v2: string[] = [];
  if (route.ifMatch !== undefined) v2.push('A stale If-Match is 412 instead of 409, with the same code stale_trip (point 7).');
  if (route.statusV2 !== undefined) v2.push(route.statusV2);
  if (v2.length > 0) description.push(`${phase === 'c' ? 'Since BE-08 phase C' : 'With API_STATUS_V2'}: ${v2.join(' ')}`);
  if (description.length > 0) op.description = description.join(' ');
  if (parameters.length > 0) op.parameters = parameters;
  op.security = auth === 'bearer' ? [{ bearer: [] }] : [];

  if (route.body === 'image') {
    op.requestBody = {
      required: true,
      content: {
        'image/webp': { schema: { type: 'string', contentMediaType: 'image/webp' } },
        'image/jpeg': { schema: { type: 'string', contentMediaType: 'image/jpeg' } },
      },
    };
  } else if (route.body !== undefined) {
    op.requestBody = { required: true, content: { 'application/json': { schema: bodySchema(route.body) } } };
  }

  const responses: Json = {};
  for (const ok of routeSuccesses(route, phase)) {
    const response: Json = { description: ok.description };
    const body = successBody(route, ok);
    const content = body === undefined ? SUCCESS_CONTENT[ok.kind] : { 'application/json': { schema: responseSchema(body, refs) } };
    if (content !== undefined) response.content = content;
    const headers: Json = {};
    if (route.etag && ok.status < 300) headers.ETag = { $ref: '#/components/headers/ETag' };
    if (ok.status === 201 && route.noLocation === undefined) headers.Location = { $ref: '#/components/headers/Location' };
    if (Object.keys(headers).length > 0) response.headers = headers;
    if (phase === 'compat' && ok.statusV2 !== undefined) response['x-api-status-v2'] = ok.statusV2;
    responses[String(ok.status)] = response;
  }
  const problems = routeProblems(route, phase);
  for (const status of [...problems.keys()].sort((a, b) => a - b)) {
    const codes = problems.get(status)!;
    const plain = [...codes.values()].every((side) => side === 'both');
    const shared = SHARED_RESPONSES[status];
    if (plain && shared !== undefined && shared.codes.join() === [...codes.keys()].sort().join()) {
      responses[String(status)] = { $ref: `#/components/responses/${shared.name}` };
      continue;
    }
    responses[String(status)] = problemResponse(status, codes);
  }
  responses.default = { $ref: '#/components/responses/Problem' };
  op.responses = responses;
  return op;
}

export function buildOpenApiDocument(routes: readonly RouteDoc[] = ROUTES, options: DocumentOptions = {}): Json {
  const phase = options.phase ?? 'compat';
  const paths: Record<string, Json> = {};
  const refs = new Set<string>();
  for (const route of routes) {
    const item = (paths[route.path] ??= {});
    if (item[route.method] !== undefined) throw new Error(`Twice in the registry: ${route.method.toUpperCase()} ${route.path}`);
    item[route.method] = operation(route, phase, refs);
  }
  const successSchemas = responseComponents(refs);
  const clash = Object.keys(successSchemas).filter((name) => ['Problem', 'ValidationProblem', 'Issue', 'Envelope'].includes(name));
  if (clash.length > 0) throw new Error(`responses.ts names clash with built-in components: ${clash.join(', ')}`);
  const sortedPaths = Object.fromEntries(Object.keys(paths).sort().map((path) => [path, paths[path]!]));
  const tags = [...new Set(routes.map((r) => r.tag))].sort().map((name) => ({ name }));

  return {
    openapi: OPENAPI_VERSION,
    info: {
      title: 'TPlan API',
      version: '0',
      description:
        'Generated from backend/src/openapi/registry.ts and the zod schemas of the routes (npm run openapi --workspace=backend). ' +
        'Do not edit by hand: docs/api/README.md. ' +
        (phase === 'c'
          ? 'BE-08 phase C: the statuses of docs/api/status-codes-transition.md are the only ones.'
          : 'Both sides of API_STATUS_V2 (docs/api/status-codes-transition.md) are described: an answer only one side ' +
            'gives says so in its description and in `x-api-status-v2` (off: only without the flag, the default; on: only ' +
            'with it). Each operation names what changes in its description.'),
    },
    servers: [{ url: '/' }],
    tags,
    paths: sortedPaths,
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'A Keycloak access token.' },
      },
      schemas: {
        Problem: PROBLEM_SCHEMA,
        ValidationProblem: {
          allOf: [
            { $ref: '#/components/schemas/Problem' },
            { type: 'object', required: ['issues'], properties: { issues: { type: 'array', items: { $ref: '#/components/schemas/Issue' } } } },
          ],
        },
        Issue: ISSUE_SCHEMA,
        Envelope: ENVELOPE_SCHEMA,
        ...successSchemas,
      },
      parameters: {
        IfMatchRequired: {
          name: 'If-Match',
          in: 'header',
          required: false,
          description: 'The version last seen, quoted ("3"). A lone owner may leave it out; anyone else gets 428 without it.',
          schema: { type: 'string' },
        },
        IfMatchOptional: {
          name: 'If-Match',
          in: 'header',
          required: false,
          description: 'The version last seen, quoted. Checked when sent.',
          schema: { type: 'string' },
        },
        IdempotencyKey: {
          name: 'Idempotency-Key',
          in: 'header',
          required: false,
          description: 'Retry-safe create: the same key and body answer the first result again.',
          schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
        },
      },
      headers: {
        ETag: { description: 'The new version of the row, quoted.', schema: { type: 'string' } },
        RetryAfter: { description: 'Seconds to wait.', schema: { type: 'integer', minimum: 0 } },
        Location: {
          description: 'The path of the created row (BE-08 point 5). A replay with the same Idempotency-Key sends it again.',
          schema: { type: 'string' },
        },
      },
      responses: {
        ...Object.fromEntries(Object.entries(SHARED_RESPONSES).map(([status, { name, codes }]) => [name, problemResponse(Number(status), codes)])),
        Problem: { description: 'Any other error.', content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: '#/components/schemas/Problem' } } } },
      },
    },
  };
}

/** The file docs/api/openapi.json holds: stable formatting, one trailing newline. */
export function renderOpenApiDocument(options: DocumentOptions = {}): string {
  return `${JSON.stringify(buildOpenApiDocument(ROUTES, options), null, 2)}\n`;
}
