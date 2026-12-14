/**
 * A minimal JSON Schema validator for the planner's output (audit 2026-12-12 AI-07 / FM1-04).
 *
 * It implements only the keywords the generated schema uses (frontend/src/data/generated/aiPlan.schema.json,
 * produced from the server's zod schema by backend/src/validation/ai-plan-schema.ts) plus `additionalProperties:
 * false`, which the provider profile adds. Any other keyword is refused when the schema is checked
 * (`assertSupported`), so a new keyword in the generated file fails loudly in tests instead of being ignored.
 *
 * Pure: no DOM, no network, no dependency.
 */

export type JsonType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';

export interface JsonSchema {
  $comment?: string;
  type?: JsonType | JsonType[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
}

/** Every keyword this validator understands. */
export const SUPPORTED_KEYWORDS: readonly (keyof JsonSchema)[] = [
  '$comment',
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
];

export type SchemaIssue =
  | { path: (string | number)[]; keyword: 'type'; expected: JsonType[] }
  | { path: (string | number)[]; keyword: 'required'; property: string }
  | { path: (string | number)[]; keyword: 'additionalProperties'; property: string }
  | { path: (string | number)[]; keyword: 'minItems' | 'maxItems'; limit: number };

const TYPES: readonly JsonType[] = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];

/** Throws when the schema uses a keyword or a type this validator does not implement. */
export function assertSupported(schema: JsonSchema, path = '#'): void {
  for (const key of Object.keys(schema)) {
    if (!(SUPPORTED_KEYWORDS as readonly string[]).includes(key)) throw new Error(`jsonSchema: unsupported keyword "${key}" at ${path}`);
  }
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  for (const t of types) if (!TYPES.includes(t)) throw new Error(`jsonSchema: unsupported type "${String(t)}" at ${path}`);
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    throw new Error(`jsonSchema: additionalProperties must be a boolean at ${path}`);
  }
  for (const [k, child] of Object.entries(schema.properties ?? {})) assertSupported(child, `${path}/properties/${k}`);
  if (schema.items) assertSupported(schema.items, `${path}/items`);
}

function typeOf(v: unknown): JsonType | 'other' {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return 'number';
  if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'object') return typeof v as JsonType;
  return 'other'; // undefined, function, bigint, symbol: never valid JSON
}

function matchesType(v: unknown, t: JsonType): boolean {
  const actual = typeOf(v);
  if (t === 'integer') return actual === 'number' && Number.isInteger(v);
  return actual === t;
}

/** Most issues reported for one value (a runaway answer should not build a huge list). */
export const MAX_ISSUES = 50;

/**
 * The issues of `value` against `schema`, in document order: for an object its type, its required keys, then each
 * property in the schema's order; for a list its type, its size, then each item. A value of the wrong type is not
 * looked into. Empty when the value is valid.
 */
export function validateJson(schema: JsonSchema, value: unknown): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  const visit = (s: JsonSchema, v: unknown, path: (string | number)[]): void => {
    if (issues.length >= MAX_ISSUES) return;
    if (s.type !== undefined) {
      const expected = Array.isArray(s.type) ? s.type : [s.type];
      if (!expected.some((t) => matchesType(v, t))) {
        issues.push({ path, keyword: 'type', expected });
        return;
      }
    }
    if (typeOf(v) === 'object') {
      const o = v as Record<string, unknown>;
      for (const key of s.required ?? []) {
        if (!Object.prototype.hasOwnProperty.call(o, key) || o[key] === undefined) issues.push({ path, keyword: 'required', property: key });
      }
      const props = s.properties ?? {};
      for (const [key, child] of Object.entries(props)) {
        if (Object.prototype.hasOwnProperty.call(o, key) && o[key] !== undefined) visit(child, o[key], [...path, key]);
      }
      if (s.additionalProperties === false) {
        for (const key of Object.keys(o)) {
          if (!Object.prototype.hasOwnProperty.call(props, key)) issues.push({ path, keyword: 'additionalProperties', property: key });
        }
      }
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) issues.push({ path, keyword: 'minItems', limit: s.minItems });
      if (s.maxItems !== undefined && v.length > s.maxItems) issues.push({ path, keyword: 'maxItems', limit: s.maxItems });
      if (s.items) v.forEach((item, i) => visit(s.items!, item, [...path, i]));
    }
  };
  visit(schema, value, []);
  return issues.slice(0, MAX_ISSUES);
}

export interface StrictProfileOptions {
  /** Keep minItems / maxItems (Gemini documents them; for OpenAI's strict mode they were not confirmed, so they go). */
  keepItemCaps: boolean;
}

/**
 * The schema as a provider's constrained decoding wants it (structured output): every object lists all its
 * properties as required and allows no other key, the way OpenAI's strict mode needs them; an optional key stays
 * optional in meaning because its type already admits null. A coordinate the server also accepts as a decimal
 * string is asked for as a number only. `$comment` is left out. The result is stricter than the schema the answer
 * is validated with, so whatever the provider enforces still passes `validateJson(schema, ...)`.
 */
export function strictProfile(schema: JsonSchema, opts: StrictProfileOptions): JsonSchema {
  const out: JsonSchema = {};
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const narrowed = types.includes('number') ? types.filter((t) => t !== 'string') : types;
    out.type = narrowed.length === 1 ? narrowed[0]! : narrowed;
  }
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, strictProfile(v, opts)]));
    out.required = Object.keys(schema.properties);
    out.additionalProperties = false;
  }
  if (schema.items) out.items = strictProfile(schema.items, opts);
  if (opts.keepItemCaps) {
    if (schema.minItems !== undefined) out.minItems = schema.minItems;
    if (schema.maxItems !== undefined) out.maxItems = schema.maxItems;
  }
  return out;
}
