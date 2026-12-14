// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { providerById } from '../src/data/aiProviders';
import { listModels, parseModelList, pickDefaultModel } from '../src/modules/ai/models';
import { AiProviderError, callProvider } from '../src/modules/ai/providers';

// Model list + retired-model handling with a fake fetch. Nothing here talks to a real provider.

const KEY = 'AIzaFAKE-models-key-1234567890';
const gemini = providerById('gemini')!;
const openai = providerById('openai')!;
const openrouter = providerById('openrouter')!;

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const fakeFetch = (res: Response | (() => Response)) =>
  vi.fn(async () => (typeof res === 'function' ? res() : res)) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

const GEMINI_LIST = {
  models: [
    { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
    { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.9-pro-preview', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/gemini-3.8-flash-tts', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/imagen-4', supportedGenerationMethods: ['predict'] },
  ],
};

describe('parseModelList', () => {
  it('Gemini keeps only generateContent text models, strips models/, best first', () => {
    const list = parseModelList(gemini, GEMINI_LIST);
    const ids = list.map((m) => m.id);
    expect(ids).toContain('gemini-3.8-flash');
    expect(ids).not.toContain('gemini-embedding-001');
    expect(ids).not.toContain('gemini-3.8-flash-tts');
    expect(ids).not.toContain('text-embedding-004');
    expect(ids).not.toContain('imagen-4');
    expect(ids[0]).toBe('gemini-3.8-flash');
    expect(list[0]!.label).toBe('Gemini 3.8 Flash (gemini-3.8-flash)');
  });

  it('OpenAI keeps chat models, drops audio/embedding/image and models past their shutdown date', () => {
    const list = parseModelList(
      openai,
      {
        data: [
          { id: 'gpt-6-luna' },
          { id: 'gpt-6-astra' },
          { id: 'gpt-4o-mini', shutdown_date: '2020-01-01' },
          { id: 'gpt-4o-mini-tts' },
          { id: 'gpt-realtime-2.1-mini' },
          { id: 'text-embedding-3-small' },
          { id: 'whisper-1' },
          { id: 'dall-e-3' },
          { id: 'o9' },
        ],
      },
      Date.parse('2026-10-29'),
    );
    expect(list.map((m) => m.id).sort()).toEqual(['gpt-6-astra', 'gpt-6-luna', 'o9']);
  });

  it('OpenRouter keeps models whose output is text only and which take text', () => {
    const list = parseModelList(openrouter, {
      data: [
        { id: 'openai/gpt-6-luna', name: 'GPT Luna', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
        { id: 'x/image-maker', architecture: { input_modalities: ['text'], output_modalities: ['image'] } },
        { id: 'x/embedder', architecture: { output_modalities: ['embeddings'] } },
        { id: 'x/no-arch' },
      ],
    });
    expect(list.map((m) => m.id).sort()).toEqual(['openai/gpt-6-luna', 'x/no-arch']);
  });

  it('drops ids that could not be sent safely, duplicates, and junk shapes', () => {
    const list = parseModelList(openrouter, { data: [{ id: 'a/../b' }, { id: 'ok/one' }, { id: 'ok/one' }, { id: '<script>' }, 7, null] });
    expect(list.map((m) => m.id)).toEqual(['ok/one']);
    expect(parseModelList(gemini, null)).toEqual([]);
    expect(parseModelList(gemini, { models: 'no' })).toEqual([]);
  });
});

describe('pickDefaultModel', () => {
  it('picks the provider fast model when the provider lists it', () => {
    const list = parseModelList(gemini, GEMINI_LIST);
    const withFast = [...list, { id: gemini.fastModel, label: gemini.fastModel }];
    expect(pickDefaultModel(gemini, withFast)).toBe('gemini-3.6-flash');
    expect(pickDefaultModel(gemini, [{ id: 'gemini-3.1-flash-lite', label: 'a' }, { id: 'gemini-3.5-flash-lite', label: 'b' }])).toBe('gemini-3.5-flash-lite');
  });

  it('picks the best light-tier id when the fast model is gone, not a preview or pro model', () => {
    const list = parseModelList(gemini, {
      models: [
        { name: 'models/gemini-3.4-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.7-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-4.0-flash-preview', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-4.0-pro', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.9-flash-lite', supportedGenerationMethods: ['generateContent'] },
      ],
    });
    expect(pickDefaultModel(gemini, list)).toBe('gemini-3.9-flash-lite');
  });

  it('OpenAI prefers a small current alias over a flagship or a dated snapshot', () => {
    const list = parseModelList(openai, { data: [{ id: 'gpt-7-astra' }, { id: 'gpt-7-mini-2026-01-01' }, { id: 'gpt-7-mini' }, { id: 'gpt-6.1-terra' }] });
    expect(pickDefaultModel(openai, list)).toBe('gpt-7-mini');
  });

  it('picks the best flash when the list has no light tier', () => {
    const list = parseModelList(gemini, { models: [{ name: 'models/gemini-3.4-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-3.7-flash', supportedGenerationMethods: ['generateContent'] }] });
    expect(pickDefaultModel(gemini, list)).toBe('gemini-3.7-flash');
  });

  it('returns the registry fast model for an empty list', () => {
    expect(pickDefaultModel(openai, [])).toBe(openai.fastModel);
  });
});

describe('listModels', () => {
  it('GETs the registry URL with the key in a header only, no body, no cookies', async () => {
    const f = fakeFetch(json(GEMINI_LIST));
    const list = await listModels({ provider: gemini, apiKey: KEY, fetchImpl: f });
    expect(list.length).toBeGreaterThan(0);
    const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
    expect(url).not.toContain(KEY);
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
    expect(init.credentials).toBe('omit');
  });

  it('uses a bearer header for OpenAI and OpenRouter', async () => {
    for (const p of [openai, openrouter]) {
      const f = fakeFetch(json({ data: [{ id: p === openai ? 'gpt-6-luna' : 'openai/gpt-6-luna' }] }));
      await listModels({ provider: p, apiKey: 'sk-test-key-0123456789abcdef', fetchImpl: f });
      const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
      expect(url.startsWith(p.origin)).toBe(true);
      expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer sk-test-key-0123456789abcdef');
    }
  });

  it('turns a refused key into an auth error with the key scrubbed', async () => {
    const f = fakeFetch(json({ error: { message: `API key not valid: ${KEY}` } }, 400));
    const err = (await listModels({ provider: gemini, apiKey: KEY, fetchImpl: f }).catch((e: unknown) => e)) as AiProviderError;
    expect(err.kind).toBe('auth');
    expect(err.message).not.toContain(KEY);
  });

  it('fails clearly on a network error, an empty key, a non-JSON answer and an empty list', async () => {
    const boom = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    expect(((await listModels({ provider: gemini, apiKey: KEY, fetchImpl: boom }).catch((e) => e)) as AiProviderError).kind).toBe('network');
    expect(((await listModels({ provider: gemini, apiKey: ' ', fetchImpl: boom }).catch((e) => e)) as AiProviderError).kind).toBe('auth');
    expect(((await listModels({ provider: gemini, apiKey: KEY, fetchImpl: fakeFetch(new Response('<html>')) }).catch((e) => e)) as AiProviderError).kind).toBe('bad_response');
    expect(((await listModels({ provider: gemini, apiKey: KEY, fetchImpl: fakeFetch(json({ models: [] })) }).catch((e) => e)) as AiProviderError).kind).toBe('bad_response');
  });

  it('a 404 on the list is not reported as a retired model', async () => {
    const f = fakeFetch(json({ error: { message: 'not found' } }, 404));
    expect(((await listModels({ provider: gemini, apiKey: KEY, fetchImpl: f }).catch((e) => e)) as AiProviderError).kind).toBe('bad_response');
  });
});

describe('retired model on generation', () => {
  const call = async (res: Response) => (await callProvider({ provider: gemini, apiKey: KEY, system: 's', user: 'u', fetchImpl: fakeFetch(res) }).catch((e: unknown) => e)) as AiProviderError;

  it('Google 404 keeps the provider message and is typed model_unavailable', async () => {
    const msg = 'This model models/gemini-2.0-flash is no longer available. Please update your code to use models/gemini-3.8-flash.';
    const err = await call(json({ error: { message: msg, status: 'NOT_FOUND' } }, 404));
    expect(err.kind).toBe('model_unavailable');
    expect(err.status).toBe(404);
    expect(err.message).toContain('no longer available');
  });

  it('the same wording on a 400/403 is recognised too', async () => {
    expect((await call(json({ error: { message: 'The model is no longer available' } }, 400))).kind).toBe('model_unavailable');
    expect((await call(json({ error: { message: 'The model `gpt-x` does not exist or you do not have access to it.' } }, 403))).kind).toBe('model_unavailable');
  });

  it('a wrong key stays an auth error', async () => {
    expect((await call(json({ error: { message: 'API key not valid. Please pass a valid API key.' } }, 400))).kind).toBe('auth');
    expect((await call(json({ error: { message: 'Incorrect API key provided' } }, 401))).kind).toBe('auth');
  });
});
