/**
 * The success and error contract of the OpenAPI document, checked against real answers (BE-08, roadmap ficha 08).
 *
 * `call` (test-utils/app.ts) and the adversarial harness run every answer of every route test through
 * `responseViolations`: a status the registry does not list for that route and that side of API_STATUS_V2, a problem
 * code it does not list, or a success body that its zod schema (validation/responses.ts) does not describe exactly,
 * makes the test that reached it fail, with the line of the registry to change.
 *
 * Success bodies are checked strictly and deeply: a field the schema does not name is an error, so the document
 * cannot fall behind the route. The document itself leaves `additionalProperties` open for clients.
 */
import { z, type ZodTypeAny } from 'zod';
import { apiStatusV2 } from '../http/status-v2';
import { routeProblems, routeSuccesses, successBody } from '../openapi/document';
import { ROUTES, type RouteDoc } from '../openapi/registry';

/** The registry entry of a request path (`/api/trips/12?x=1`): the one with the most literal segments wins. */
export function routeFor(method: string, path: string): RouteDoc | undefined {
  const want = path.split('?')[0]!.split('/');
  let best: RouteDoc | undefined;
  let bestLiterals = -1;
  for (const route of ROUTES) {
    if (route.method !== method.toLowerCase()) continue;
    const have = route.path.split('/');
    if (have.length !== want.length) continue;
    if (!have.every((seg, i) => (seg.startsWith('{') ? want[i] !== '' : seg === want[i]))) continue;
    const literals = have.filter((seg) => !seg.startsWith('{')).length;
    if (literals > bestLiterals) {
      best = route;
      bestLiterals = literals;
    }
  }
  return best;
}

const strictCache = new WeakMap<ZodTypeAny, ZodTypeAny>();

/**
 * The same schema with every object strict, at any depth: an unknown key anywhere is an issue. Effects and other
 * wrappers the response schemas do not use are left as they are (and then not strict inside).
 */
export function deepStrict(schema: ZodTypeAny): ZodTypeAny {
  const cached = strictCache.get(schema);
  if (cached) return cached;
  let out: ZodTypeAny = schema;
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(Object.entries(schema.shape as Record<string, ZodTypeAny>).map(([k, v]) => [k, deepStrict(v)]));
    out = z.object(shape).strict();
  } else if (schema instanceof z.ZodArray) out = z.array(deepStrict(schema.element));
  else if (schema instanceof z.ZodNullable) out = deepStrict(schema.unwrap()).nullable();
  else if (schema instanceof z.ZodOptional) out = deepStrict(schema.unwrap()).optional();
  else if (schema instanceof z.ZodUnion) out = z.union((schema.options as ZodTypeAny[]).map(deepStrict) as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]);
  else if (schema instanceof z.ZodDiscriminatedUnion) {
    const options = [...(schema.options as z.ZodObject<z.ZodRawShape>[])].map((o) => deepStrict(o) as z.ZodObject<z.ZodRawShape>);
    out = z.discriminatedUnion(schema.discriminator as string, options as [z.ZodObject<z.ZodRawShape>, ...z.ZodObject<z.ZodRawShape>[]]);
  }
  strictCache.set(schema, out);
  return out;
}

function issueLines(error: z.ZodError, limit = 8): string[] {
  const lines = error.issues.slice(0, limit).map((i) => {
    const where = i.path.length > 0 ? i.path.join('.') : '(body)';
    const keys = i.code === 'unrecognized_keys' ? ` ${JSON.stringify(i.keys)}` : '';
    return `${where}: ${i.message}${keys}`;
  });
  if (error.issues.length > limit) lines.push(`... and ${error.issues.length - limit} more`);
  return lines;
}

const WHERE = 'backend/src/openapi/registry.ts';

/** How many success bodies this test file checked against a schema: a test can prove the check really ran. */
export const responseChecks = { bodies: 0 };

export interface Answer {
  method: string;
  path: string;
  status: number;
  headers: Headers;
  /** The parsed JSON body, or `{ raw }` when it was not JSON. */
  body: unknown;
  env: { API_STATUS_V2?: string | undefined } | undefined;
}

/**
 * What is wrong with one answer against the registry: empty when the route is not in it (an unknown path, an
 * excluded probe), or when the answer is what the document says.
 */
export function responseViolations(a: Answer): string[] {
  if (a.method.toUpperCase() === 'HEAD' || a.method.toUpperCase() === 'OPTIONS') return [];
  const route = routeFor(a.method, a.path);
  if (!route) return [];
  const entry = `${route.method.toUpperCase()} ${route.path}`;
  const v2 = apiStatusV2(a.env);
  const side = v2 ? 'on' : 'off';
  const out: string[] = [];

  if (a.status < 400) {
    const listed = routeSuccesses(route).filter((ok) => ok.status === a.status);
    const ok = listed.find((s) => s.statusV2 === undefined || s.statusV2 === side) ?? listed[0];
    if (!ok) {
      const known = routeSuccesses(route).map((s) => s.status).join(', ');
      return [`${a.status} is not a documented success of ${entry} (it lists ${known}): add it to \`ok\` in ${WHERE}`];
    }
    if (ok.statusV2 !== undefined && ok.statusV2 !== side) {
      out.push(`${a.status} is documented for ${entry} only ${ok.statusV2 === 'on' ? 'with' : 'without'} API_STATUS_V2 (\`statusV2: '${ok.statusV2}'\` in ${WHERE})`);
    }
    const schema = successBody(route, ok);
    const isJson = (a.headers.get('content-type') ?? '').includes('json');
    if (schema && isJson) {
      const parsed = deepStrict(schema).safeParse(a.body);
      if (parsed.success) responseChecks.bodies++;
      else {
        out.push(
          `the ${a.status} body of ${entry} does not match its schema (\`response\` in ${WHERE}, schemas in backend/src/validation/responses.ts): ` +
            issueLines(parsed.error).join('; '),
        );
      }
    }
    return out;
  }

  const code = (a.body as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return []; // problemViolations already says the body is not a problem
  const codes = routeProblems(route).get(a.status);
  const codeSide = codes?.get(code);
  if (codeSide === undefined) {
    out.push(
      `${a.status} ${code} is not a documented error of ${entry}: add \`problems: { ${a.status}: ['${code}'] }\` to its entry in ${WHERE} ` +
        `(or to the shared codes in backend/src/openapi/document.ts if every route of its kind answers it)`,
    );
  } else if (codeSide !== 'both' && codeSide !== side) {
    out.push(`${a.status} ${code} is documented for ${entry} only ${codeSide === 'on' ? 'with' : 'without'} API_STATUS_V2 (\`problemsV2\` in ${WHERE})`);
  }
  return out;
}
