import { zodToJsonSchema } from 'zod-to-json-schema';
import { ImportTripSchema } from './import';

// Audit 2026-12-12 AI-07 / FM1-04 / I-2: the trip a planner model returns is the body of POST /api/trips/import.
// There is ONE zod schema for it, ImportTripSchema (import.ts); this module only derives the JSON Schema the
// browser needs from it, so the provider request, the browser check and the server check cannot drift.
//
// The generated document is committed at frontend/src/data/generated/aiPlan.schema.json (the frontend has no zod).
// Regenerate with `npm run gen:ai-plan-schema --workspace=backend`; ai-plan-schema.test.ts fails while it is stale.

/** The planner's output schema: the same object the save route validates with (not a copy). */
export const AiPlanSchema = ImportTripSchema;

/** Where the generated JSON Schema lives, relative to the repo root. */
export const AI_PLAN_SCHEMA_FILE = 'frontend/src/data/generated/aiPlan.schema.json';

/**
 * Keywords the generated document keeps: the structure (types, nullability, required keys, nesting, list caps).
 * Value rules (string length, patterns, date format, coordinate range) are left out on purpose: the browser repairs
 * those (clamps long text, drops bad times and coordinates with a warning, rejects bad dates with its own message)
 * and the server enforces them on save with this same zod schema. The browser validator (frontend
 * src/modules/ai/jsonSchema.ts) implements exactly these keywords and refuses any other.
 */
export const MODEL_PROFILE_KEYWORDS = ['type', 'properties', 'required', 'items', 'minItems', 'maxItems'] as const;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Node = { [k: string]: Json };

const isNode = (v: Json | undefined): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `{ anyOf: [{ type: X }, { type: 'null' }] }` becomes `{ type: [X, 'null'] }`; other anyOf shapes are an error. */
function collapseNullable(node: Node): Node {
  const anyOf = node['anyOf'];
  if (!Array.isArray(anyOf)) return node;
  const branches = anyOf.filter(isNode);
  const nonNull = branches.filter((b) => b['type'] !== 'null');
  if (branches.length !== anyOf.length || nonNull.length !== 1 || branches.length - nonNull.length !== 1) {
    throw new Error('ai-plan schema: only "X or null" unions are supported');
  }
  const { anyOf: _drop, ...rest } = node;
  const inner = nonNull[0]!;
  const types = Array.isArray(inner['type']) ? inner['type'] : [inner['type'] as Json];
  return { ...rest, ...inner, type: [...types, 'null'] };
}

/** Keep only MODEL_PROFILE_KEYWORDS, recursively, in a stable key order. */
export function toModelProfile(input: Node): Node {
  const node = collapseNullable(input);
  const out: Node = {};
  for (const key of MODEL_PROFILE_KEYWORDS) {
    const v = node[key];
    if (v === undefined) continue;
    if (key === 'properties' && isNode(v)) {
      out[key] = Object.fromEntries(Object.entries(v).map(([k, child]) => [k, toModelProfile(child as Node)]));
    } else if (key === 'items' && isNode(v)) {
      out[key] = toModelProfile(v);
    } else {
      out[key] = v;
    }
  }
  return out;
}

/** The JSON Schema of the planner's output, in the model profile, as committed for the frontend. */
export function aiPlanJsonSchema(): Node {
  const raw = zodToJsonSchema(AiPlanSchema, {
    $refStrategy: 'none',
    // What the schema accepts as input (the trip the model writes), not what the transforms produce.
    effectStrategy: 'input',
    pipeStrategy: 'input',
    target: 'jsonSchema7',
  }) as Node;
  return {
    $comment: 'Generated from ImportTripSchema (backend/src/validation/import.ts) by backend/src/validation/ai-plan-schema-cli.ts. Do not edit: run npm run gen:ai-plan-schema --workspace=backend.',
    ...toModelProfile(raw),
  };
}

/** The exact file text (two-space JSON and a final newline), so the drift test can compare bytes. */
export function aiPlanJsonSchemaText(): string {
  return `${JSON.stringify(aiPlanJsonSchema(), null, 2)}\n`;
}
