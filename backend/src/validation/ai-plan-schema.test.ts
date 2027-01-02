import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AI_PLAN_SCHEMA_FILE, AiPlanSchema, MODEL_PROFILE_KEYWORDS, aiPlanJsonSchema, aiPlanJsonSchemaText, toModelProfile } from './ai-plan-schema';
import { IMPORT_LIMITS, ImportTripSchema } from './import';

// Audit 2026-12-12 AI-07 / I-2: the planner's JSON Schema is generated from the zod schema of POST /api/trips/import
// and committed for the frontend. This is the drift guard: change the zod schema without regenerating and it fails.

const committed = readFileSync(resolve(__dirname, '../../..', AI_PLAN_SCHEMA_FILE), 'utf8');

type Node = Record<string, unknown>;
function walk(node: Node, visit: (n: Node, path: string) => void, path = '#'): void {
  visit(node, path);
  const props = node['properties'] as Record<string, Node> | undefined;
  if (props) for (const [k, child] of Object.entries(props)) walk(child, visit, `${path}/properties/${k}`);
  const items = node['items'] as Node | undefined;
  if (items) walk(items, visit, `${path}/items`);
}

describe('planner output schema (ai-plan-schema.ts)', () => {
  it('is the schema the save route validates with, not a copy', () => {
    expect(AiPlanSchema).toBe(ImportTripSchema);
  });

  it(`the committed ${AI_PLAN_SCHEMA_FILE} is up to date (run npm run gen:ai-plan-schema --workspace=backend)`, () => {
    expect(committed).toBe(aiPlanJsonSchemaText());
  });

  it('keeps only the model-profile keywords the browser validator implements', () => {
    const allowed = new Set<string>([...MODEL_PROFILE_KEYWORDS, '$comment']);
    walk(aiPlanJsonSchema(), (n, path) => {
      for (const key of Object.keys(n)) expect(allowed.has(key), `${path}: ${key}`).toBe(true);
    });
  });

  it('carries the import caps and required keys of the zod schema', () => {
    const doc = aiPlanJsonSchema() as Node;
    const dests = (doc['properties'] as Record<string, Node>)['destinations']!;
    expect(doc['required']).toEqual(['name', 'destinations']);
    expect(dests['minItems']).toBe(1);
    expect(dests['maxItems']).toBe(IMPORT_LIMITS.destinations);
    const dest = dests['items'] as Node;
    expect(dest['required']).toEqual(['city_name', 'country']);
    const days = (dest['properties'] as Record<string, Node>)['days']!;
    expect(days['maxItems']).toBe(IMPORT_LIMITS.daysPerDestination);
    const acts = ((days['items'] as Node)['properties'] as Record<string, Node>)['activities']!;
    expect(acts['maxItems']).toBe(IMPORT_LIMITS.activitiesPerDay);
    // What the model may not set never reaches the schema (import.ts omits it).
    const act = (acts['items'] as Node)['properties'] as Record<string, Node>;
    expect(Object.keys(act).sort()).toEqual(['address', 'is_optional', 'lat', 'lng', 'name', 'notes', 'time']);
  });

  it('turns "X or null" into a type list and refuses any other union', () => {
    expect(toModelProfile({ anyOf: [{ type: 'string', maxLength: 5 }, { type: 'null' }] })).toEqual({ type: ['string', 'null'] });
    expect(() => toModelProfile({ anyOf: [{ type: 'string' }, { type: 'number' }] })).toThrow(/X or null/);
  });
});
