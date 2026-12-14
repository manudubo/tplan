import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { ZodTypeAny } from 'zod';
import { CreateDestinationSchema, CreateTripSchema, UpdateTripSchema } from './schemas';
import { CreateExpenseSchema } from './budget';
import { ImportTripSchema } from './import';
import { fromZodIssue, RULE_CODES } from './issues';

// Server half of contracts/validation-issues.json (FP-15). The frontend half (frontend/tests/server-issues.test.ts)
// checks that every code reads in English and Spanish. Together they make the 422 a contract by code and params, so
// a client never has to read the English `message`.

type Part = string | number | boolean | null | { repeat: [string, number] } | Part[] | { [k: string]: Part };
interface Case {
  id: string;
  schema: string;
  body: Record<string, Part>;
  issues: Array<{ path: string; code: string; params?: Record<string, unknown> }>;
}

const contract = JSON.parse(readFileSync(join(__dirname, '../../../contracts/validation-issues.json'), 'utf8')) as {
  rule_codes: string[];
  zod_codes: string[];
  cases: Case[];
};

const SCHEMAS: Record<string, ZodTypeAny> = {
  CreateTripSchema,
  UpdateTripSchema,
  CreateDestinationSchema,
  CreateExpenseSchema,
  ImportTripSchema,
};

function expand(p: Part): unknown {
  if (Array.isArray(p)) return p.map(expand);
  if (p && typeof p === 'object') {
    if ('repeat' in p && Array.isArray(p.repeat)) return (p.repeat[0] as string).repeat(p.repeat[1] as number);
    return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, expand(v)]));
  }
  return p;
}

describe('422 issues: code and params, not English text (FP-15)', () => {
  it('the rule codes are the contract list, in order', () => {
    expect([...RULE_CODES]).toEqual(contract.rule_codes);
  });

  it.each(contract.cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const schema = SCHEMAS[c.schema];
    expect(schema, `unknown schema ${c.schema}`).toBeDefined();
    const result = schema!.safeParse(expand(c.body));
    expect(result.success).toBe(false);
    if (result.success) return;
    const issues = result.error.issues.map(fromZodIssue);
    expect(issues.map(({ message: _message, ...rest }) => rest)).toEqual(c.issues);
    for (const issue of issues) {
      expect(typeof issue.message).toBe('string'); // kept for older readers
      expect([...contract.rule_codes, ...contract.zod_codes]).toContain(issue.code);
    }
  });
});
