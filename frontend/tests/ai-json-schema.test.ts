// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { assertSupported, MAX_ISSUES, validateJson, type JsonSchema } from '../src/modules/ai/jsonSchema';
import { AI_PLAN_SCHEMA, DESTINATION_SCHEMA, STOP_DAYS_SCHEMA } from '../src/modules/ai/planSchema';
import { DRAFT_LIMITS } from '../src/modules/ai/draft';

// Audit 2026-12-12 AI-07 / FM1-04: the browser checks the model's answer with the JSON Schema generated from the
// server's zod schema, through this small validator (no dependency). These tests pin the subset it implements.

const person: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    age: { type: ['integer', 'null'] },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2 },
  },
  required: ['name'],
};

describe('jsonSchema: the subset', () => {
  it('accepts a valid value and optional keys left out', () => {
    expect(validateJson(person, { name: 'A', age: 3, tags: ['x'] })).toEqual([]);
    expect(validateJson(person, { name: 'A' })).toEqual([]);
    expect(validateJson(person, { name: 'A', age: null, extra: 1 })).toEqual([]);
  });

  it('type: names the path and the expected types; integer is a whole number; a wrong type is not looked into', () => {
    expect(validateJson(person, [])).toEqual([{ path: [], keyword: 'type', expected: ['object'] }]);
    expect(validateJson(person, { name: 5 })).toEqual([{ path: ['name'], keyword: 'type', expected: ['string'] }]);
    expect(validateJson(person, { name: 'A', age: 1.5 })).toEqual([{ path: ['age'], keyword: 'type', expected: ['integer', 'null'] }]);
    expect(validateJson(person, { name: 'A', tags: 'x' })).toEqual([{ path: ['tags'], keyword: 'type', expected: ['array'] }]);
    expect(validateJson({ type: 'number' }, Number.NaN)).toEqual([]);
    expect(validateJson({ type: 'string' }, undefined)).toHaveLength(1);
  });

  it('required: a missing key (or one set to undefined) is an issue, null is a type question', () => {
    expect(validateJson(person, {})).toEqual([{ path: [], keyword: 'required', property: 'name' }]);
    expect(validateJson(person, { name: undefined })).toEqual([{ path: [], keyword: 'required', property: 'name' }]);
    expect(validateJson(person, { name: null })).toEqual([{ path: ['name'], keyword: 'type', expected: ['string'] }]);
  });

  it('minItems, maxItems and items, with index paths', () => {
    expect(validateJson(person, { name: 'A', tags: [] })).toEqual([{ path: ['tags'], keyword: 'minItems', limit: 1 }]);
    expect(validateJson(person, { name: 'A', tags: ['a', 'b', 3] })).toEqual([
      { path: ['tags'], keyword: 'maxItems', limit: 2 },
      { path: ['tags', 2], keyword: 'type', expected: ['string'] },
    ]);
  });

  it('additionalProperties: false names each unknown key', () => {
    expect(validateJson({ ...person, additionalProperties: false }, { name: 'A', x: 1 })).toEqual([
      { path: [], keyword: 'additionalProperties', property: 'x' },
    ]);
  });

  it('caps the number of issues', () => {
    const many = validateJson({ type: 'array', items: { type: 'string' } }, Array.from({ length: 500 }, () => 1));
    expect(many).toHaveLength(MAX_ISSUES);
  });

  it('refuses a schema with a keyword or type it does not implement', () => {
    expect(() => assertSupported({ type: 'string', pattern: '^a$' } as JsonSchema)).toThrow(/unsupported keyword "pattern"/);
    expect(() => assertSupported({ properties: { a: { anyOf: [] } } } as unknown as JsonSchema)).toThrow(/#\/properties\/a/);
    expect(() => assertSupported({ type: 'date' } as unknown as JsonSchema)).toThrow(/unsupported type/);
    expect(() => assertSupported({ additionalProperties: {} } as unknown as JsonSchema)).toThrow(/boolean/);
  });
});

describe('planSchema: the generated planner schema', () => {
  it('uses only the implemented keywords', () => {
    expect(() => assertSupported(AI_PLAN_SCHEMA)).not.toThrow();
  });

  it('carries the same per-list caps as DRAFT_LIMITS', () => {
    expect(AI_PLAN_SCHEMA.properties!['destinations']!.maxItems).toBe(DRAFT_LIMITS.destinations);
    expect(DESTINATION_SCHEMA.properties!['days']!.maxItems).toBe(DRAFT_LIMITS.daysPerDestination);
    expect(DESTINATION_SCHEMA.properties!['days']!.items!.properties!['activities']!.maxItems).toBe(DRAFT_LIMITS.activitiesPerDay);
  });

  it('the stop stage asks for { days } with the days of a destination', () => {
    expect(STOP_DAYS_SCHEMA.required).toEqual(['days']);
    expect(STOP_DAYS_SCHEMA.properties!['days']).toBe(DESTINATION_SCHEMA.properties!['days']);
    expect(validateJson(STOP_DAYS_SCHEMA, { days: [{ date: '2026-04-01', activities: [{ name: 'A' }] }] })).toEqual([]);
    expect(validateJson(STOP_DAYS_SCHEMA, { day: [] })).toEqual([{ path: [], keyword: 'required', property: 'days' }]);
  });
});
