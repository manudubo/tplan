// Writes the planner's JSON Schema (ai-plan-schema.ts) to the file the frontend imports.
// Usage: npm run gen:ai-plan-schema --workspace=backend
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AI_PLAN_SCHEMA_FILE, aiPlanJsonSchemaText } from './ai-plan-schema';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const target = resolve(root, AI_PLAN_SCHEMA_FILE);
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, aiPlanJsonSchemaText());
console.log(`wrote ${AI_PLAN_SCHEMA_FILE}`);
