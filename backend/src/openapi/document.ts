/**
 * Builds the OpenAPI 3.1 document of the public API from the route registry and the zod schemas the routes validate
 * with (BE-08, docs/api/README.md). Pure: same code in, same JSON out, so docs/api/openapi.json can be compared with it.
 */
import type { ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { PROBLEM_CONTENT_TYPE, PROBLEM_MEMBERS, PROBLEM_TYPE_BASE } from '../http/problem';
import { ROUTES, type RouteDoc, type SuccessDoc } from './registry';

type Json = Record<string, unknown>;

export const OPENAPI_VERSION = '3.1.0';

/**
 * JSON Schema of a request body. Draft 7 output: numeric `exclusiveMinimum` and no tuple `items`, which is also valid
 * JSON Schema 2020-12, the dialect of OpenAPI 3.1. Inlined (no $ref), without `$schema`.
 */
export function bodySchema(schema: ZodTypeAny): Json {
  const out = zodToJsonSchema(schema, { target: 'jsonSchema7', $refStrategy: 'none' }) as Json;
  delete out.$schema;
  return out;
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
  description: 'Every JSON success. The shape of `data` per route is not described yet (docs/api/README.md).',
  required: ['success'],
  properties: { success: { const: true }, data: {}, message: { type: 'string' } },
};

/** The codes every route of its kind may answer, on top of its own. */
function sharedProblems(route: RouteDoc): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>();
  const add = (status: number, ...codes: string[]) => {
    const set = out.get(status) ?? new Set<string>();
    for (const code of codes) set.add(code);
    out.set(status, set);
  };
  const params = pathParams(route.path);
  const auth = route.auth ?? 'bearer';

  add(429, 'rate_limited');
  add(500, 'internal_error', 'configuration_error');
  add(503, 'service_unavailable', 'schema_not_migrated');
  if (auth === 'bearer') {
    add(401, 'missing_token', 'invalid_token', 'token_revoked');
    add(403, 'insufficient_scope');
    add(409, 'account_deleting');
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
  if (route.ifMatch === 'required') {
    add(400, 'invalid_if_match');
    add(409, 'stale_trip');
    add(428, 'precondition_required');
  } else if (route.ifMatch === 'optional' || route.ifMatch === 'honoured') {
    add(400, 'invalid_if_match');
    add(409, 'stale_trip');
  }
  if (route.idempotent) {
    add(400, 'invalid_idempotency_key');
    add(409, 'idempotency_in_progress');
    add(422, 'idempotency_key_reused');
  }
  for (const [status, codes] of Object.entries(route.problems ?? {})) add(Number(status), ...codes);
  return out;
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
  413: 'Too large',
  415: 'Unsupported media type',
  422: 'Unprocessable',
  428: 'Precondition required',
  429: 'Too many requests',
  500: 'Server error',
  502: 'Upstream unavailable',
  503: 'Unavailable',
};

function problemResponse(status: number, codes: readonly string[]): Json {
  const response: Json = {
    description: `${STATUS_TEXT[status] ?? 'Error'}: ${codes.join(', ')}.`,
    content: { [PROBLEM_CONTENT_TYPE]: { schema: { $ref: `#/components/schemas/${status === 422 ? 'ValidationProblem' : 'Problem'}` } } },
  };
  if (status === 429 || codes.includes('idempotency_in_progress')) response.headers = { 'Retry-After': { $ref: '#/components/headers/RetryAfter' } };
  return response;
}

/** Answers most routes share word for word: one component each, referenced, instead of the same text 80 times. */
const SHARED_RESPONSES: Record<number, { name: string; codes: readonly string[] }> = {
  401: { name: 'NotSignedIn', codes: ['invalid_token', 'missing_token', 'token_revoked'] },
  429: { name: 'TooManyRequests', codes: ['rate_limited'] },
  500: { name: 'ServerError', codes: ['configuration_error', 'internal_error'] },
  503: { name: 'Unavailable', codes: ['schema_not_migrated', 'service_unavailable'] },
};

function operation(route: RouteDoc): Json {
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
  if (route.ifMatch === 'honoured') description.push('Only the owner writes this row: If-Match is checked when sent (a stale version is 409 stale_trip) but not required, and every write moves the version on.');
  const v2: string[] = [];
  if (route.ifMatch !== undefined) v2.push('A stale If-Match is 412 instead of 409, with the same code stale_trip (point 7).');
  if (route.statusV2 !== undefined) v2.push(route.statusV2);
  if (v2.length > 0) description.push(`With API_STATUS_V2: ${v2.join(' ')}`);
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
  for (const ok of route.ok ?? [{ status: 200, kind: 'json', description: 'Done.' }]) {
    const response: Json = { description: ok.description };
    const content = SUCCESS_CONTENT[ok.kind];
    if (content !== undefined) response.content = content;
    const headers: Json = {};
    if (route.etag && ok.status < 300) headers.ETag = { $ref: '#/components/headers/ETag' };
    if (ok.status === 201 && route.noLocation === undefined) headers.Location = { $ref: '#/components/headers/Location' };
    if (Object.keys(headers).length > 0) response.headers = headers;
    responses[String(ok.status)] = response;
  }
  const problems = sharedProblems(route);
  for (const status of [...problems.keys()].sort((a, b) => a - b)) {
    const codes = [...problems.get(status)!].sort();
    const shared = SHARED_RESPONSES[status];
    if (shared !== undefined && shared.codes.join() === codes.join()) {
      responses[String(status)] = { $ref: `#/components/responses/${shared.name}` };
      continue;
    }
    responses[String(status)] = problemResponse(status, codes);
  }
  responses.default = { $ref: '#/components/responses/Problem' };
  op.responses = responses;
  return op;
}

export function buildOpenApiDocument(routes: readonly RouteDoc[] = ROUTES): Json {
  const paths: Record<string, Json> = {};
  for (const route of routes) {
    const item = (paths[route.path] ??= {});
    if (item[route.method] !== undefined) throw new Error(`Twice in the registry: ${route.method.toUpperCase()} ${route.path}`);
    item[route.method] = operation(route);
  }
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
        'The statuses are those of the default deployment. A backend with API_STATUS_V2=true answers the new ones of ' +
        'docs/api/status-codes-transition.md, given in the description of each operation they change.',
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
export function renderOpenApiDocument(): string {
  return `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`;
}
