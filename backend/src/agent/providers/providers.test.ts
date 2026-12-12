// The real model adapters (item 15): request and answer mapping, errors, timeouts, and the key. Mocked fetch only; no
// network, no real key.
import { describe, it, expect } from 'vitest';
import { runPlannerAgent } from '../loop';
import type { ModelRequest } from '../provider';
import { toolSpecs } from '../tools';
import { staticTripReader, type RawTripForAgent } from '../trip-view';
import { geminiBody, geminiProvider, geminiTurn } from './gemini';
import { AgentProviderError, CallIds } from './http';
import { createProvider, isValidModelId, modelHoldsKey, type AgentProviderId } from './index';
import { chatBody, chatProvider, chatTurn, OPENAI_TARGET, OPENROUTER_TARGET } from './openai-chat';

const KEY = 'AIzaFAKE-test-key-0123456789abcdef';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** A fetch that answers from a list and keeps what it was sent. */
function fakeFetch(answers: (Response | (() => Response | Promise<Response>) | Error)[]) {
  const sent: Sent[] = [];
  let i = 0;
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) }, body: JSON.parse(String(init?.body)) });
    const a = answers[Math.min(i, answers.length - 1)];
    i += 1;
    if (a instanceof Error) throw a;
    return typeof a === 'function' ? a() : a.clone();
  }) as typeof fetch;
  return { impl, sent };
}

/** A fetch that never answers until it is aborted (as a real fetch does). */
function hangingFetch(): typeof fetch {
  return ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException(`aborted while sending ${KEY}`, 'AbortError')));
    })) as unknown as typeof fetch;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const REQUEST: ModelRequest = {
  system: 'SYSTEM',
  messages: [
    { role: 'user', content: 'Plan day 1' },
    { role: 'assistant', content: '', calls: [{ id: 'call_0', name: 'list_places', arguments: { dayId: 700 } }] },
    { role: 'tool', toolCallId: 'call_0', name: 'list_places', content: '{"places":[]}' },
  ],
  tools: toolSpecs(),
};

async function caught(p: Promise<unknown>): Promise<AgentProviderError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(AgentProviderError);
    return err as AgentProviderError;
  }
  throw new Error('expected a provider error');
}

function trip(): RawTripForAgent {
  return {
    id: 7,
    name: 'Kansai',
    start_date: '2026-04-01',
    end_date: '2026-04-01',
    destinations: [
      {
        id: 70,
        city_name: 'Kyoto',
        country: 'Japan',
        start_date: '2026-04-01',
        end_date: '2026-04-01',
        hotel: null,
        days: [{ id: 700, date: '2026-04-01', label: null, activities: [{ id: 7000, name: 'Fushimi Inari', time: null, notes: null, maps_url: null, is_optional: false, version: 2 }] }],
      },
    ],
  };
}

describe('Gemini adapter', () => {
  it('maps the conversation: system instruction, tools as JSON Schema, a model turn with its signature, grouped results', () => {
    const ids = new CallIds();
    // The answer that produced call_0 carried a thought signature: it must go back with the call.
    geminiTurn({ candidates: [{ content: { parts: [{ functionCall: { name: 'list_places', args: { dayId: 700 } }, thoughtSignature: 'SIG' }] } }] }, ids);
    const two: ModelRequest = {
      ...REQUEST,
      messages: [
        ...REQUEST.messages.slice(0, 1),
        { role: 'assistant', content: '', calls: [{ id: 'call_0', name: 'list_places', arguments: { dayId: 700 } }, { id: 'x', name: 'list_days', arguments: {} }] },
        { role: 'tool', toolCallId: 'call_0', name: 'list_places', content: 'A' },
        { role: 'tool', toolCallId: 'x', name: 'list_days', content: 'B' },
      ],
    };
    const body = geminiBody(two, ids) as { systemInstruction: unknown; contents: { role: string; parts: Record<string, unknown>[] }[]; tools: { functionDeclarations: Record<string, unknown>[] }[]; toolConfig: unknown };
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'SYSTEM' }] });
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
    const decl = body.tools[0]!.functionDeclarations;
    expect(decl.map((d) => d['name'])).toEqual(toolSpecs().map((t) => t.name));
    expect(decl[2]!['parametersJsonSchema']).toMatchObject({ type: 'object', properties: { dayId: { type: 'integer' } } });
    expect(body.contents.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    expect(body.contents[1]!.parts[0]).toEqual({ functionCall: { name: 'list_places', args: { dayId: 700 } }, thoughtSignature: 'SIG' });
    expect(body.contents[2]!.parts).toEqual([
      { functionResponse: { name: 'list_places', response: { content: 'A' } } },
      { functionResponse: { name: 'list_days', response: { content: 'B' } } },
    ]);
    expect(JSON.stringify(body)).not.toContain(KEY);
  });

  it('reads function calls (with their provider ids), a final text without thoughts, and the usage counters', async () => {
    const { impl, sent } = fakeFetch([
      json({
        candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { id: 'fc-1', name: 'list_days', args: {} } }] } }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
      }),
      json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'thinking...', thought: true }, { text: 'Listo.' }] } }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 3 },
      }),
    ]);
    const p = geminiProvider({ apiKey: KEY, model: 'gemini-3.6-flash', fetchImpl: impl });
    const first = await p.complete({ ...REQUEST, messages: REQUEST.messages.slice(0, 1) });
    expect(first).toEqual({ type: 'tool_calls', calls: [{ id: 'fc-1', name: 'list_days', arguments: {} }] });
    const second = await p.complete({
      ...REQUEST,
      messages: [
        REQUEST.messages[0]!,
        { role: 'assistant', content: '', calls: [{ id: 'fc-1', name: 'list_days', arguments: {} }] },
        { role: 'tool', toolCallId: 'fc-1', name: 'list_days', content: '{}' },
      ],
    });
    expect(second).toEqual({ type: 'final', text: 'Listo.' });
    expect(sent[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent');
    expect(sent[0]!.headers['x-goog-api-key']).toBe(KEY);
    // The provider's call id goes back on the call and on its result.
    const contents = sent[1]!.body['contents'] as { parts: Record<string, { id?: string }>[] }[];
    expect(contents[1]!.parts[0]!['functionCall']!.id).toBe('fc-1');
    expect(contents[2]!.parts[0]!['functionResponse']!.id).toBe('fc-1');
    for (const s of sent) {
      expect(s.url).not.toContain(KEY);
      expect(JSON.stringify(s.body)).not.toContain(KEY);
    }
    expect(p.usage?.()).toMatchObject({ requests: 2, inputTokens: 320, outputTokens: 18 });
  });

  it('a stop reason of safety or a blocked prompt is blocked, a cut answer is truncated, a malformed call is bad_response', () => {
    const ids = new CallIds();
    expect(() => geminiTurn({ candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] }, ids)).toThrow(expect.objectContaining({ kind: 'blocked' }));
    expect(() => geminiTurn({ promptFeedback: { blockReason: 'OTHER' } }, ids)).toThrow(expect.objectContaining({ kind: 'blocked' }));
    expect(() => geminiTurn({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'half' }] } }] }, ids)).toThrow(expect.objectContaining({ kind: 'truncated' }));
    expect(() => geminiTurn({ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] }, ids)).toThrow(expect.objectContaining({ kind: 'bad_response' }));
    expect(() => geminiTurn({}, ids)).toThrow(expect.objectContaining({ kind: 'bad_response' }));
  });

  it('a 400 that names API_KEY_INVALID is auth; the provider text, which echoes the key, is not kept', async () => {
    const { impl } = fakeFetch([
      json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: `API key not valid: ${KEY}`, details: [{ reason: 'API_KEY_INVALID' }] } }, 400),
    ]);
    const err = await caught(geminiProvider({ apiKey: KEY, model: 'm', fetchImpl: impl }).complete(REQUEST));
    expect(err.kind).toBe('auth');
    expect(err.status).toBe(400);
    expect(err.code).toBe('INVALID_ARGUMENT');
    expect(`${err.message}${err.stack}${JSON.stringify(err)}`).not.toContain(KEY);
  });
});

describe('OpenAI and OpenRouter adapter', () => {
  it('maps the conversation to Chat Completions: tool_calls with string arguments, one tool message per call', () => {
    const ids = new CallIds();
    const body = chatBody(OPENAI_TARGET, 'gpt-6-luna', REQUEST, ids) as { messages: Record<string, unknown>[]; tools: unknown[]; tool_choice: string };
    expect(body.messages).toEqual([
      { role: 'system', content: 'SYSTEM' },
      { role: 'user', content: 'Plan day 1' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'list_places', arguments: '{"dayId":700}' } }] },
      { role: 'tool', tool_call_id: 'call_0', content: '{"places":[]}' },
    ]);
    expect(body.tool_choice).toBe('auto');
    expect(body.tools[0]).toMatchObject({ type: 'function', function: { name: 'get_trip_summary', parameters: { type: 'object' } } });
    expect(body).toHaveProperty('max_completion_tokens');
    expect(body).not.toHaveProperty('temperature');
    const routed = chatBody(OPENROUTER_TARGET, 'openrouter/auto', REQUEST, ids);
    expect(routed).toHaveProperty('max_tokens');
    expect(routed).toHaveProperty('temperature', 0.2);
  });

  it('reads tool calls (arguments parsed, or kept as text when not JSON), a final answer and the usage', async () => {
    const { impl, sent } = fakeFetch([
      json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_abc', type: 'function', function: { name: 'list_places', arguments: '{"dayId":700}' } },
                { id: 'call_def', type: 'function', function: { name: 'list_places', arguments: '{dayId:' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 90, completion_tokens: 12 },
      }),
      json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Hecho.' } }], usage: { prompt_tokens: 150, completion_tokens: 4 } }),
    ]);
    const p = chatProvider(OPENAI_TARGET, { apiKey: KEY, model: 'gpt-6-luna', fetchImpl: impl });
    expect(await p.complete(REQUEST)).toEqual({
      type: 'tool_calls',
      calls: [
        { id: 'call_abc', name: 'list_places', arguments: { dayId: 700 } },
        { id: 'call_def', name: 'list_places', arguments: '{dayId:' },
      ],
    });
    expect(await p.complete(REQUEST)).toEqual({ type: 'final', text: 'Hecho.' });
    expect(sent[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(sent[0]!.headers['Authorization']).toBe(`Bearer ${KEY}`);
    expect(JSON.stringify(sent.map((s) => s.body))).not.toContain(KEY);
    expect(p.usage?.()).toMatchObject({ requests: 2, inputTokens: 240, outputTokens: 16 });
  });

  it('a provider id that is not a short token gets one of ours, and the original goes back to the provider', async () => {
    const long = `toolu_${'x'.repeat(80)}`;
    const { impl, sent } = fakeFetch([
      json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: long, type: 'function', function: { name: 'list_days', arguments: '' } }] } }] }),
      json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }),
    ]);
    const p = chatProvider(OPENROUTER_TARGET, { apiKey: KEY, model: 'openrouter/auto', fetchImpl: impl });
    const turn = (await p.complete({ ...REQUEST, messages: REQUEST.messages.slice(0, 1) })) as { calls: { id: string; arguments: unknown }[] };
    expect(turn.calls[0]).toEqual({ id: 'call_0', name: 'list_days', arguments: {} });
    await p.complete({
      ...REQUEST,
      messages: [REQUEST.messages[0]!, { role: 'assistant', content: '', calls: [{ id: 'call_0', name: 'list_days', arguments: {} }] }, { role: 'tool', toolCallId: 'call_0', name: 'list_days', content: '{}' }],
    });
    const msgs = sent[1]!.body['messages'] as { tool_calls?: { id: string }[]; tool_call_id?: string }[];
    expect(msgs[2]!.tool_calls![0]!.id).toBe(long);
    expect(msgs[3]!.tool_call_id).toBe(long);
    expect(sent[0]!.url).toBe('https://openrouter.ai/api/v1/chat/completions');
  });

  it('content_filter and a refusal are blocked, length is truncated, a 200 with an error object is mapped by its code', () => {
    const ids = new CallIds();
    expect(() => chatTurn({ choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }, ids)).toThrow(expect.objectContaining({ kind: 'blocked' }));
    expect(() => chatTurn({ choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I cannot' } }] }, ids)).toThrow(expect.objectContaining({ kind: 'blocked' }));
    expect(() => chatTurn({ choices: [{ finish_reason: 'length', message: { content: 'half' } }] }, ids)).toThrow(expect.objectContaining({ kind: 'truncated' }));
    expect(() => chatTurn({ error: { code: 429, message: 'slow down' } }, ids)).toThrow(expect.objectContaining({ kind: 'rate_limit' }));
    expect(() => chatTurn({ error: { code: 401, message: `bad key ${KEY}` } }, ids)).toThrow(expect.objectContaining({ kind: 'auth' }));
    expect(() => chatTurn({ choices: [] }, ids)).toThrow(expect.objectContaining({ kind: 'bad_response' }));
  });
});

describe('errors, timeouts and the key (every provider)', () => {
  const PROVIDERS: AgentProviderId[] = ['gemini', 'openai', 'openrouter'];

  it.each(PROVIDERS)('%s: HTTP statuses map to kinds, Retry-After is kept, the provider text is not', async (id) => {
    const cases: [Response, string][] = [
      [json({ error: { message: `Incorrect API key provided: ${KEY}`, code: 'invalid_api_key' } }, 401), 'auth'],
      [json({ error: { message: 'no' } }, 403), 'auth'],
      [json({ error: { message: 'quota' } }, 429, { 'Retry-After': '17' }), 'rate_limit'],
      [json({ error: { message: 'no such model' } }, 404), 'model_unavailable'],
      [json({ error: { message: 'boom' } }, 503), 'server'],
      [json({ error: { message: 'bad' } }, 422), 'bad_request'],
      [new Response('not json', { status: 200 }), 'bad_response'],
    ];
    for (const [res, kind] of cases) {
      const { impl } = fakeFetch([res]);
      const err = await caught(createProvider(id, { apiKey: KEY, model: 'm', fetchImpl: impl }).complete(REQUEST));
      expect(err.kind).toBe(kind);
      if (kind === 'rate_limit') expect(err.retryAfterS).toBe(17);
      expect(`${err.message}${JSON.stringify(err)}${err.code ?? ''}`).not.toContain(KEY);
    }
  });

  it.each(PROVIDERS)('%s: a fetch that throws (its message holds the key) is network, with none of its text', async (id) => {
    const { impl } = fakeFetch([new TypeError(`fetch failed for key ${KEY}`)]);
    const err = await caught(createProvider(id, { apiKey: KEY, model: 'm', fetchImpl: impl }).complete(REQUEST));
    expect(err.kind).toBe('network');
    expect(`${err.message}${err.stack}`).not.toContain(KEY);
  });

  it.each(PROVIDERS)('%s: a call that does not answer in time is a timeout', async (id) => {
    const err = await caught(createProvider(id, { apiKey: KEY, model: 'm', fetchImpl: hangingFetch(), timeoutMs: 20 }).complete(REQUEST));
    expect(err.kind).toBe('timeout');
    expect(`${err.message}${err.stack}`).not.toContain(KEY);
  });

  it.each(PROVIDERS)('%s: the run deadline (outer signal) ends the call in progress as a timeout', async (id) => {
    const deadline = new AbortController();
    const pending = createProvider(id, { apiKey: KEY, model: 'm', fetchImpl: hangingFetch(), signal: deadline.signal }).complete(REQUEST);
    deadline.abort();
    expect((await caught(pending)).kind).toBe('timeout');
  });

  it.each(PROVIDERS)('%s: an answer larger than the cap is too_large, read or declared', async (id) => {
    const { impl } = fakeFetch([new Response(JSON.stringify({ pad: 'x'.repeat(5_000) }), { status: 200 })]);
    expect((await caught(createProvider(id, { apiKey: KEY, model: 'm', fetchImpl: impl, maxResponseChars: 1_000 }).complete(REQUEST))).kind).toBe('too_large');
    const declared = fakeFetch([new Response('{}', { status: 200, headers: { 'Content-Length': '99999999' } })]);
    expect((await caught(createProvider(id, { apiKey: KEY, model: 'm', fetchImpl: declared.impl }).complete(REQUEST))).kind).toBe('too_large');
  });

  it.each(PROVIDERS)('%s: a whole run that fails at the provider ends provider_error, and its result holds no key', async (id) => {
    const { impl } = fakeFetch([json({ error: { message: `key ${KEY} is wrong` } }, 401)]);
    const result = await runPlannerAgent({
      env: { AI_AGENT_ENABLED: 'true' },
      provider: createProvider(id, { apiKey: KEY, model: 'm', fetchImpl: impl }),
      reader: staticTripReader(trip()),
      tripId: 7,
      request: 'Plan',
    });
    expect(result).toMatchObject({ status: 'provider_error', error: 'auth', steps: 1, proposal: null, final: null });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe('model ids and keys', () => {
  it('model ids follow the browser planner rule', () => {
    for (const ok of ['gemini-3.6-flash', 'openrouter/auto', 'anthropic/claude-x:free']) expect(isValidModelId(ok)).toBe(true);
    for (const bad of ['', '../x', 'a//b', 'has space', 'x?key=1', 'a'.repeat(101), '-lead']) expect(isValidModelId(bad)).toBe(false);
  });

  it('a model field that holds the key is caught', () => {
    expect(modelHoldsKey(KEY, KEY)).toBe(true);
    expect(modelHoldsKey(`models/${KEY}`, KEY)).toBe(true);
    expect(modelHoldsKey(KEY.slice(0, 20), KEY)).toBe(true);
    expect(modelHoldsKey('gemini-3.6-flash', KEY)).toBe(false);
  });
});
