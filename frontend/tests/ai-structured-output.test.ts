// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { AI_PROVIDERS, providerById } from '../src/data/aiProviders';
import { assertSupported, strictProfile, validateJson, type JsonSchema } from '../src/modules/ai/jsonSchema';
import { AI_PLAN_SCHEMA, STOP_DAYS_SCHEMA } from '../src/modules/ai/planSchema';
import { buildBody, callProvider, providerResponseSchema } from '../src/modules/ai/providers';
import { planTrip } from '../src/modules/ai/plan';
import { requestStopChunk } from '../src/modules/ai/stopDetails';
import type { PlanRequest } from '../src/modules/ai/prompt';

// Audit 2026-12-12 AI-07 / FM1-04: the planner sends its JSON Schema to the provider (structured output) instead of
// only asking for "JSON", in the request format each provider documents. The answer is validated either way.

const gemini = providerById('gemini')!;
const openai = providerById('openai')!;
const openrouter = providerById('openrouter')!;
const PLAN = { name: 'trip_plan', schema: AI_PLAN_SCHEMA };
const REQ: PlanRequest = { prompt: 'Temples in Kyoto', days: 1, style: 'balanced', startDate: '2026-04-01' };
const TRIP = { name: 'Kyoto', destinations: [{ city_name: 'Kyoto', country: 'Japan', days: [{ date: '2026-04-01', activities: [{ name: 'Fushimi Inari' }] }] }] };

// Request bodies are read loosely: the shapes are what the tests assert.
type Body = Record<string, any>;

function objects(s: JsonSchema, visit: (o: JsonSchema) => void): void {
  if (s.properties) visit(s);
  for (const child of Object.values(s.properties ?? {})) objects(child, visit);
  if (s.items) objects(s.items, visit);
}

/** A fake provider that records each request body and answers `text` in the provider's own shape. */
function recorder(style: 'gemini' | 'openai', text: string, first?: Response) {
  const bodies: Body[] = [];
  const answer = () =>
    style === 'gemini'
      ? { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }
      : { choices: [{ message: { content: text }, finish_reason: 'stop' }] };
  const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Body);
    if (first && bodies.length === 1) return first;
    return new Response(JSON.stringify(answer()), { status: 200 });
  }) as unknown as typeof fetch;
  return { bodies, fetchImpl };
}

describe('strictProfile', () => {
  const strict = strictProfile(AI_PLAN_SCHEMA, { keepItemCaps: true });

  it('every object lists all its keys as required and allows no other key', () => {
    let seen = 0;
    objects(strict, (o) => {
      seen++;
      expect(o.required).toEqual(Object.keys(o.properties!));
      expect(o.additionalProperties).toBe(false);
    });
    expect(seen).toBe(5); // trip, destination, hotel, day, activity
  });

  it('asks for coordinates as numbers, keeps null, and uses only keywords the validator implements', () => {
    const dest = strict.properties!['destinations']!.items!;
    expect(dest.properties!['lat']!.type).toEqual(['number', 'null']);
    expect(dest.properties!['hotel']!.type).toEqual(['object', 'null']);
    expect(JSON.stringify(strict)).not.toContain('$comment');
    expect(() => assertSupported(strict)).not.toThrow();
  });

  it('is stricter than the validation schema: an answer that follows it always passes', () => {
    const full = {
      name: 'T', description: null, start_date: null, end_date: null, countries: ['JP'],
      destinations: [{
        city_name: 'K', country: 'J', start_date: null, end_date: null, lat: 35, lng: 135, zoom_level: null, hotel: null,
        days: [{ date: '2026-04-01', label: null, activities: [{ name: 'A', address: null, lat: null, lng: null, notes: null, is_optional: false, time: null }] }],
      }],
    };
    expect(validateJson(strict, full)).toEqual([]);
    expect(validateJson(AI_PLAN_SCHEMA, full)).toEqual([]);
    expect(validateJson(strict, TRIP).length).toBeGreaterThan(0); // keys left out: the provider would not produce it
  });

  it('drops the list caps only when asked (OpenAI)', () => {
    const noCaps = JSON.stringify(strictProfile(AI_PLAN_SCHEMA, { keepItemCaps: false }));
    expect(noCaps).not.toMatch(/minItems|maxItems/);
    expect(strict.properties!['destinations']!.maxItems).toBe(20);
  });
});

describe('buildBody with a response schema', () => {
  it('Gemini: responseMimeType plus responseJsonSchema in generationConfig', () => {
    const body = buildBody(gemini, 'gemini-x', 'S', 'U', { responseSchema: PLAN }) as Body;
    expect(body['generationConfig'].responseMimeType).toBe('application/json');
    expect(body['generationConfig'].responseJsonSchema).toEqual(strictProfile(AI_PLAN_SCHEMA, { keepItemCaps: true }));
    expect(body['response_format']).toBeUndefined();
  });

  it('OpenAI: response_format json_schema, strict, named', () => {
    const body = buildBody(openai, 'gpt-x', 'S', 'U', { responseSchema: PLAN }) as Body;
    expect(body['response_format']).toEqual({
      type: 'json_schema',
      json_schema: { name: 'trip_plan', strict: true, schema: strictProfile(AI_PLAN_SCHEMA, { keepItemCaps: false }) },
    });
  });

  it('OpenRouter: unchanged (the routed model may not support it)', () => {
    expect(buildBody(openrouter, 'a/b', 'S', 'U', { responseSchema: PLAN })).toEqual(buildBody(openrouter, 'a/b', 'S', 'U'));
    expect(providerResponseSchema(openrouter, AI_PLAN_SCHEMA)).toBeNull();
  });

  it('without a schema every provider gets the request it had before', () => {
    expect((buildBody(openai, 'gpt-x', 'S', 'U') as Body)['response_format']).toEqual({ type: 'json_object' });
    expect((buildBody(gemini, 'g', 'S', 'U') as Body)['generationConfig'].responseJsonSchema).toBeUndefined();
  });

  it('every listed provider says how it asks for structured output', () => {
    for (const p of AI_PROVIDERS) expect(['gemini', 'openai-strict', 'none']).toContain(p.structuredOutput);
  });
});

describe('the planner stages send their schema', () => {
  it('a one-request plan sends the trip schema (Gemini) and validates the answer', async () => {
    const { bodies, fetchImpl } = recorder('gemini', JSON.stringify(TRIP));
    const r = await planTrip({ provider: gemini, apiKey: 'k-123456', request: REQ, fetchImpl, retryDelaysMs: [] });
    expect(r.ok).toBe(true);
    expect(bodies[0]!['generationConfig'].responseJsonSchema.properties.destinations).toBeDefined();
  });

  it('a stop chunk sends the stop-days schema (OpenAI)', async () => {
    const days = { days: [{ date: '2026-04-01', label: null, activities: [{ name: 'Fushimi Inari', time: null, notes: null, is_optional: false, lat: null, lng: null }] }] };
    const { bodies, fetchImpl } = recorder('openai', JSON.stringify(days));
    const stop = { city_name: 'Kyoto', country: 'Japan', start_date: '2026-04-01', end_date: '2026-04-01', lat: 35.01, lng: 135.76 };
    const r = await requestStopChunk({
      provider: openai,
      apiKey: 'k-123456',
      fetchImpl,
      retryDelaysMs: [],
      context: {
        request: REQ,
        outline: { name: 'Kyoto', description: null, countries: ['JP'], stops: [stop] },
        stopIndex: 0,
        chunk: { start: '2026-04-01', end: '2026-04-01' },
        chunkIndex: 0,
        chunkCount: 1,
      },
    });
    expect(r.ok).toBe(true);
    const format = bodies[0]!['response_format'];
    expect(format.json_schema.name).toBe('stop_days');
    expect(format.json_schema.schema).toEqual(strictProfile(STOP_DAYS_SCHEMA, { keepItemCaps: false }));
  });

  it('a 400 that refuses the schema is asked once more with plain JSON', async () => {
    const refused = new Response(JSON.stringify({ error: { message: "Invalid schema for response_format 'trip_plan'" } }), { status: 400 });
    const { bodies, fetchImpl } = recorder('openai', '{"ok":1}', refused);
    const text = await callProvider({ provider: openai, apiKey: 'k-123456', system: 'S', user: 'U', responseSchema: PLAN, fetchImpl, retryDelaysMs: [], stream: false });
    expect(text).toBe('{"ok":1}');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!['response_format'].type).toBe('json_schema');
    expect(bodies[1]!['response_format']).toEqual({ type: 'json_object' });
  });

  it('a 400 that does not name the schema is not retried', async () => {
    const refused = new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 400 });
    const { bodies, fetchImpl } = recorder('openai', '{}', refused);
    await expect(callProvider({ provider: openai, apiKey: 'k-123456', system: 'S', user: 'U', responseSchema: PLAN, fetchImpl, retryDelaysMs: [], stream: false })).rejects.toMatchObject({ kind: 'auth' });
    expect(bodies).toHaveLength(1);
  });
});
