/**
 * The planner's output schema in the browser (audit 2026-12-12 AI-07 / FM1-04 / I-2).
 *
 * One source: the server's zod schema for POST /api/trips/import. backend/src/validation/ai-plan-schema.ts turns it
 * into the JSON document imported here (regenerate with `npm run gen:ai-plan-schema --workspace=backend`; a backend
 * test fails while the committed file is stale). This module only names the parts the stages need.
 *
 * Pure: no DOM, no network.
 */

import generated from '@/data/generated/aiPlan.schema.json';
import { assertSupported, type JsonSchema } from './jsonSchema';

/** The whole trip a one-request plan returns (and the shape every draft is checked against before the preview). */
export const AI_PLAN_SCHEMA: JsonSchema = generated as JsonSchema;
assertSupported(AI_PLAN_SCHEMA);

function child(s: JsonSchema, ...path: string[]): JsonSchema {
  let node = s;
  for (const key of path) {
    const next = key === 'items' ? node.items : node.properties?.[key];
    if (!next) throw new Error(`planSchema: no ${path.join('.')} in the generated schema`);
    node = next;
  }
  return node;
}

/** One destination of the plan (city, dates, hotel, days). */
export const DESTINATION_SCHEMA: JsonSchema = child(AI_PLAN_SCHEMA, 'destinations', 'items');

/** What the staged planner asks of one stop (stopDetails.ts): `{ days }`, the days of a destination of the plan. */
export const STOP_DAYS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { days: child(DESTINATION_SCHEMA, 'days') },
  required: ['days'],
};
