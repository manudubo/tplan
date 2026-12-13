import { describe, it, expect, vi, afterEach } from 'vitest';
import { providerById } from '../src/data/aiProviders';
import { AiProviderError, callProvider, setDiagnosticsSink, type FallbackInfo } from '../src/modules/ai/providers';
import { formatAttempt, formatDiagnostics, newAttempt, type CallDiagnostics } from '../src/modules/ai/diagnostics';
import { setLocale } from '@/i18n/locale';
import { registerCatalog } from '@/i18n/registry';
import { es as esAi } from '@/i18n/catalog/es/ai';
import { stageModels, describeStageModels, detailsFirstByteMs, FIRST_BYTE_MS } from '../src/modules/ai/modelPolicy';
import { isSlowRightNow, testConnection, verdictFor, type ProbeResult } from '../src/modules/ai/connectionTest';

// Diagnostics, model policy, the single automatic fallback and the connection test, all against fake fetch.

const KEY = 'AIzaSyFAKEKEYFORTESTS_1234567890abcdef';
const SECRET_PROMPT = 'SECRET-PROMPT-TEXT-about-my-private-trip';
const gemini = providerById('gemini')!;
const openai = providerById('openai')!;
const base = { apiKey: KEY, system: 'SYS ' + SECRET_PROMPT, user: 'USER ' + SECRET_PROMPT };
const enc = new TextEncoder();

afterEach(() => {
  vi.useRealTimers();
  setDiagnosticsSink(null);
});

const gem = (text: string, finish?: string, usage?: Record<string, number>): string =>
  `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, ...(finish ? { finishReason: finish } : {}) }], ...(usage ? { usageMetadata: usage } : {}) })}\n\n`;

function live(): { res: Response; push: (s: string) => void; close: () => void } {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
  return { res: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }), push: (s) => ctl.enqueue(enc.encode(s)), close: () => ctl.close() };
}

const jsonRes = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
const sseRes = (chunks: string[]): Response =>
  new Response(new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

/** Never answers until aborted. */
const silent = (init?: RequestInit): Promise<Response> =>
  new Promise<Response>((_r, rej) => init!.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))));

describe('timeline recording', () => {
  it('records request size, headers, first byte, last byte, status, bytes, events and finish reason', async () => {
    vi.useFakeTimers();
    const l = live();
    const diagnostics: CallDiagnostics = { stage: 'route', attempts: [] };
    const f = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 2_000));
      return l.res;
    });
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.5-flash-lite', diagnostics, fetchImpl: f as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(5_000);
    l.push(gem('{"a"'));
    await vi.advanceTimersByTimeAsync(1_000);
    l.push(gem(':1}', 'STOP', { candidatesTokenCount: 7, thoughtsTokenCount: 3 }));
    l.close();
    await vi.advanceTimersByTimeAsync(0);
    await expect(p).resolves.toBe('{"a":1}');
    const a = diagnostics.attempts[0]!;
    expect(a).toMatchObject({ stage: 'route', model: 'gemini-3.5-flash-lite', endpoint: 'stream', status: 200, events: 2, finishReason: 'STOP', outputTokens: 7, thoughtsTokens: 3, outcome: 'ok' });
    expect(a.headersMs).toBe(2_000);
    expect(a.firstByteMs).toBe(5_000);
    expect(a.lastByteMs).toBe(6_000);
    expect(a.bytes).toBeGreaterThan(50);
    expect(a.requestChars).toBeGreaterThan(SECRET_PROMPT.length * 2);
    expect(a.thinkingLevel).toBe('low'); // accepted by every listed 3.x flash and flash-lite model when measured
  });

  it('a silent stream: headers arrive, no body byte, first-byte timeout; the failure carries the timeline', async () => {
    vi.useFakeTimers();
    const l = live();
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', stage: 'route', firstByteTimeoutMs: 45_000, retryDelaysMs: [], fetchImpl: (async () => l.res) as unknown as typeof fetch }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(46_000);
    const err = (await p) as AiProviderError;
    expect(err).toMatchObject({ kind: 'timeout', phase: 'first' });
    const a = err.diagnostics!.attempts[0]!;
    expect(a).toMatchObject({ stage: 'route', status: 200, bytes: 0, events: 0, firstByteMs: null, outcome: 'timeout', timeoutPhase: 'first', thinkingLevel: 'low' });
    expect(a.headersMs).toBe(0);
    expect(a.endedMs).toBe(45_000);
  });

  it('the diagnostics text and object never contain the key or the prompt', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: `busy ${KEY}` } }), { status: 503 }));
    const err = (await callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', stage: 'stop 2 chunk 1 of 2', retryDelaysMs: [], fetchImpl: f as unknown as typeof fetch }).catch((e: unknown) => e)) as AiProviderError;
    const text = formatDiagnostics([err.diagnostics!]);
    for (const out of [text, JSON.stringify(err.diagnostics)]) {
      expect(out).not.toContain(KEY);
      expect(out).not.toContain(SECRET_PROMPT);
      expect(out).not.toContain('SYS');
    }
    expect(text).toContain('Stage: stop 2 chunk 1 of 2');
    expect(text).toContain('Model: gemini-3.8-flash');
    expect(text).toContain('HTTP status: 503');
    expect(text).toContain('Provider error: UNAVAILABLE');
    expect(text).toContain('[key]');
  });

  it('a non-streaming request records the endpoint kind and uses the plain path', async () => {
    const diagnostics: CallDiagnostics = { stage: 't', attempts: [] };
    const f = vi.fn(async () => jsonRes({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }));
    await callProvider({ ...base, provider: gemini, model: 'gemini-3.5-flash-lite', stream: false, diagnostics, fetchImpl: f as unknown as typeof fetch });
    expect(String((f.mock.calls[0] as unknown as [string])[0])).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
    expect(diagnostics.attempts[0]).toMatchObject({ endpoint: 'non-stream', finishReason: 'STOP', events: 0 });
  });

  it('sends the sink and console.debug the same object for a failure', async () => {
    const seen: CallDiagnostics[] = [];
    setDiagnosticsSink((d) => seen.push(d));
    const dbg = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const f = vi.fn(async () => new Response('{"error":{"message":"nope"}}', { status: 401 }));
    await callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', fetchImpl: f as unknown as typeof fetch }).catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect(dbg).toHaveBeenCalledWith('[plan-with-ai] provider call', seen[0]);
    dbg.mockRestore();
  });
});

describe('truncated answers are reported with the numbers', () => {
  it('a stream that finishes quickly with MAX_TOKENS says how much and how many tokens', async () => {
    const f = vi.fn(async () => sseRes([gem('{"a":', 'MAX_TOKENS', { thoughtsTokenCount: 1900 })]));
    const err = (await callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', maxOutputTokens: 500, fetchImpl: f as unknown as typeof fetch }).catch((e: unknown) => e)) as AiProviderError;
    expect(err.kind).toBe('truncated');
    expect(err.message).toContain('cut off at the output limit of 2548 tokens');
    expect(err.message).toContain('5 characters');
    expect(err.message).toContain('1900 thinking tokens');
    expect(err.diagnostics!.attempts[0]).toMatchObject({ finishReason: 'MAX_TOKENS', thoughtsTokens: 1900, outcome: 'truncated' });
  });
});

describe('request shape for Gemini thinking', () => {
  const sent = async (model: string): Promise<{ generationConfig: Record<string, unknown> }> => {
    const f = vi.fn(async () => sseRes([gem('{}', 'STOP')]));
    await callProvider({ ...base, provider: gemini, model, maxOutputTokens: 1000, fetchImpl: f as unknown as typeof fetch });
    return JSON.parse(String((f.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as { generationConfig: Record<string, unknown> };
  };

  it('sends thinkingConfig.thinkingLevel for gemini-3 and later, with room for hidden tokens', async () => {
    const b = await sent('gemini-3.8-flash');
    expect(b.generationConfig['thinkingConfig']).toEqual({ thinkingLevel: 'low' });
    expect(b.generationConfig['maxOutputTokens']).toBeGreaterThan(1000);
    expect(b.generationConfig['responseMimeType']).toBe('application/json');
  });

  it('sends no thinking field to gemini-2.5 (thinkingLevel is for Gemini 3 and later) and no extra room', async () => {
    const b = await sent('gemini-2.5-flash');
    expect(b.generationConfig['thinkingConfig']).toBeUndefined();
    expect(b.generationConfig['maxOutputTokens']).toBe(1000);
  });
});

describe('model policy', () => {
  it('questions, route and adjustment use the default model; details too unless one is chosen; backups follow the preference order', () => {
    const m = stageModels(gemini, '');
    expect(m).toMatchObject({ questions: 'gemini-3.6-flash', route: 'gemini-3.6-flash', adjust: 'gemini-3.6-flash', details: 'gemini-3.6-flash' });
    expect(m.fallbackFor('gemini-3.6-flash')).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    const heavy = stageModels(gemini, 'gemini-3.8-flash');
    expect(heavy).toMatchObject({ questions: 'gemini-3.6-flash', route: 'gemini-3.6-flash', adjust: 'gemini-3.6-flash', details: 'gemini-3.8-flash' });
    expect(heavy.fallbackFor('gemini-3.8-flash')).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    expect(describeStageModels(heavy)).toBe('Questions and route use gemini-3.6-flash. Details use gemini-3.8-flash.');
    expect(describeStageModels(m)).toBe('Questions, route and details all use gemini-3.6-flash.');
  });

  it('takes the ids from the loaded list: only listed preferred ids, else the best light-tier id; OpenAI and OpenRouter keep theirs', () => {
    const list = [{ id: 'gemini-3.5-flash-lite', label: 'x' }, { id: 'gemini-3.9-flash', label: 'y' }];
    const m = stageModels(gemini, '', list);
    expect(m.route).toBe('gemini-3.5-flash-lite');
    expect(m.fallbackFor('gemini-3.9-flash')).toEqual(['gemini-3.5-flash-lite']);
    const none = stageModels(gemini, '', [{ id: 'gemini-4.0-flash-lite', label: 'z' }, { id: 'gemini-4.0-flash-preview', label: 'p' }]);
    expect(none.route).toBe('gemini-4.0-flash-lite');
    expect(stageModels(providerById('openrouter')!, '').route).toBe('openrouter/auto');
    expect(stageModels(openai, '').route).toBe(openai.fastModel);
  });

  it('first-byte waits: 20 s questions, 30 s route, 45 s one stop of details', () => {
    expect(FIRST_BYTE_MS).toEqual({ questions: 20_000, route: 30_000, details: 45_000 });
    expect(detailsFirstByteMs()).toBe(45_000);
  });
});

describe('single automatic fallback', () => {
  const urlOf = (c: unknown): string => String((c as [string])[0]);

  it('no first byte from the heavy model: tries the fast model once, announces it, records both attempts', async () => {
    vi.useFakeTimers();
    const infos: FallbackInfo[] = [];
    const f = vi.fn(async (url: string, init?: RequestInit) => (url.includes('3.8-flash:') ? silent(init) : sseRes([gem('{"ok":1}', 'STOP')])));
    const diagnostics: CallDiagnostics = { stage: 'route', attempts: [] };
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.5-flash-lite'], firstByteTimeoutMs: 45_000, diagnostics, retryDelaysMs: [], onFallback: (i) => infos.push(i), fetchImpl: f as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(46_000);
    await expect(p).resolves.toBe('{"ok":1}');
    expect(infos).toEqual([{ from: 'gemini-3.8-flash', to: 'gemini-3.5-flash-lite', reason: 'no-first-byte' }]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(urlOf(f.mock.calls[1])).toContain('gemini-3.5-flash-lite:streamGenerateContent');
    expect(diagnostics.attempts.map((a) => [a.model, a.outcome])).toEqual([['gemini-3.8-flash', 'timeout'], ['gemini-3.5-flash-lite', 'ok']]);
  });

  it('503 that outlasted the retries also falls back, once', async () => {
    const infos: FallbackInfo[] = [];
    const f = vi.fn(async (url: string) => (url.includes('3.8-flash:') ? new Response('{"error":{"message":"high demand","status":"UNAVAILABLE"}}', { status: 503 }) : sseRes([gem('{}', 'STOP')])));
    await callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.5-flash-lite'], retryDelaysMs: [], onFallback: (i) => infos.push(i), fetchImpl: f as unknown as typeof fetch });
    expect(infos.map((i) => i.reason)).toEqual(['overloaded']);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('does not loop: the fast model also stalls, so there are exactly two requests and both are in the error', async () => {
    vi.useFakeTimers();
    const f = vi.fn(async (_u: string, init?: RequestInit) => silent(init));
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.5-flash-lite'], firstByteTimeoutMs: 20_000, retryDelaysMs: [], fetchImpl: f as unknown as typeof fetch }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(100_000);
    const err = (await p) as AiProviderError;
    expect(err.kind).toBe('timeout');
    expect(f).toHaveBeenCalledTimes(2);
    expect(err.diagnostics!.attempts.map((a) => a.model)).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
    expect(formatDiagnostics([err.diagnostics!])).toContain('attempt 2 of 2');
  });

  it('walks the chain: first backup stalls too, second answers; each hop is announced and recorded; never more than 2 hops', async () => {
    vi.useFakeTimers();
    const infos: FallbackInfo[] = [];
    const diagnostics: CallDiagnostics = { stage: 'stop 1 chunk 1 of 1', attempts: [] };
    const f = vi.fn(async (url: string, init?: RequestInit) => (url.includes('3.1-flash-lite:') ? sseRes([gem('{"ok":2}', 'STOP')]) : silent(init)));
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.7-flash', fallbackModels: ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'], firstByteTimeoutMs: 45_000, diagnostics, retryDelaysMs: [], onFallback: (i) => infos.push(i), fetchImpl: f as unknown as typeof fetch }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(140_000);
    // (the handler is attached at once: a promise that rejects while the clock advances and is only awaited later is reported as unhandled by Node)
    expect(await p).toMatchObject({ kind: 'timeout' }); // 3rd model in the list is beyond the 2 hops
    expect(f).toHaveBeenCalledTimes(3);
    expect(infos.map((i) => [i.from, i.to])).toEqual([['gemini-3.7-flash', 'gemini-3.6-flash'], ['gemini-3.6-flash', 'gemini-3.5-flash-lite']]);
    expect(diagnostics.attempts.map((a) => a.model)).toEqual(['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);
  });

  it('the second hop can succeed', async () => {
    vi.useFakeTimers();
    const f = vi.fn(async (url: string, init?: RequestInit) => (url.includes('3.5-flash-lite:') ? sseRes([gem('{"ok":2}', 'STOP')]) : silent(init)));
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.7-flash', fallbackModels: ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'], firstByteTimeoutMs: 30_000, retryDelaysMs: [], fetchImpl: f as unknown as typeof fetch });
    await vi.advanceTimersByTimeAsync(70_000);
    await expect(p).resolves.toBe('{"ok":2}');
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('does nothing when the fallback is the same model, or for errors that are not stalls', async () => {
    vi.useFakeTimers();
    const same = vi.fn(async (_u: string, init?: RequestInit) => silent(init));
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.5-flash-lite', fallbackModels: ['gemini-3.5-flash-lite'], firstByteTimeoutMs: 5_000, retryDelaysMs: [], fetchImpl: same as unknown as typeof fetch }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    await p;
    expect(same).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    const auth = vi.fn(async () => new Response('{"error":{"message":"API key not valid"}}', { status: 400 }));
    await callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.5-flash-lite'], retryDelaysMs: [], fetchImpl: auth as unknown as typeof fetch }).catch(() => undefined);
    expect(auth).toHaveBeenCalledTimes(1);
  });

  it('a stall in the middle of the answer (idle) is not retried with another model', async () => {
    vi.useFakeTimers();
    const l = live();
    const f = vi.fn(async () => l.res);
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.5-flash-lite'], idleTimeoutMs: 10_000, retryDelaysMs: [], fetchImpl: f as unknown as typeof fetch }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    l.push(gem('{"a"'));
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await p).toMatchObject({ kind: 'timeout', phase: 'idle' });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('cancel while the fallback is running ends it as aborted and starts nothing more', async () => {
    vi.useFakeTimers();
    const ctl = new AbortController();
    const f = vi.fn(async (_u: string, init?: RequestInit) => silent(init));
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.5-flash-lite'], firstByteTimeoutMs: 20_000, retryDelaysMs: [], signal: ctl.signal, fetchImpl: f as unknown as typeof fetch }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(21_000); // first attempt stalls, fallback starts
    expect(f).toHaveBeenCalledTimes(2);
    ctl.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(((await p) as AiProviderError).kind).toBe('aborted');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('cancel during the first attempt never starts the fallback', async () => {
    vi.useFakeTimers();
    const ctl = new AbortController();
    const f = vi.fn(async (_u: string, init?: RequestInit) => silent(init));
    const p = callProvider({ ...base, provider: gemini, model: 'gemini-3.8-flash', fallbackModels: ['gemini-3.5-flash-lite'], retryDelaysMs: [], signal: ctl.signal, fetchImpl: f as unknown as typeof fetch }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_000);
    ctl.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(((await p) as AiProviderError).kind).toBe('aborted');
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('no unhandled rejection on the timeout path', () => {
  it('first-byte timeouts down a fallback chain, a mid-stream idle stall and a cancel leave no promise without a handler', async () => {
    const seen: unknown[] = [];
    const on = (e: unknown): void => { seen.push(e); };
    process.on('unhandledRejection', on);
    try {
      vi.useFakeTimers();
      const silentAll = vi.fn(async (_u: string, init?: RequestInit) => silent(init));
      const chain = callProvider({ ...base, provider: gemini, model: 'gemini-3.7-flash', fallbackModels: ['gemini-3.6-flash', 'gemini-3.5-flash-lite'], firstByteTimeoutMs: 45_000, retryDelaysMs: [], fetchImpl: silentAll as unknown as typeof fetch }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(140_000);
      expect(await chain).toMatchObject({ kind: 'timeout', phase: 'first' });

      const l = live();
      const idle = callProvider({ ...base, provider: gemini, model: 'gemini-3.6-flash', idleTimeoutMs: 10_000, retryDelaysMs: [], fetchImpl: (async () => l.res) as unknown as typeof fetch }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_000);
      l.push(gem('{"a"'));
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await idle).toMatchObject({ kind: 'timeout', phase: 'idle' });

      const ctl = new AbortController();
      const cancelled = callProvider({ ...base, provider: gemini, model: 'gemini-3.6-flash', signal: ctl.signal, retryDelaysMs: [], fetchImpl: silentAll as unknown as typeof fetch }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_000);
      ctl.abort();
      expect(await cancelled).toMatchObject({ kind: 'aborted' });

      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20)); // a macrotask: Node reports unhandled rejections after the microtask queue drains
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', on);
    }
  });
});

describe('test the connection', () => {
  const okJson = (): Response => jsonRes({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] });
  const run = (f: unknown, extra: Record<string, unknown> = {}) =>
    testConnection({ provider: gemini, apiKey: KEY, model: 'gemini-3.8-flash', fetchImpl: f as typeof fetch, firstByteTimeoutMs: 30_000, ...extra });

  it('stream ok and non-stream ok: sends a one-word prompt with a small cap, streaming first', async () => {
    const f = vi.fn(async (url: string) => (url.includes('streamGenerateContent') ? sseRes([gem('OK', 'STOP')]) : okJson()));
    const r = await run(f);
    expect(r.stream.ok && r.plain.ok).toBe(true);
    expect(r.verdict).toMatch(/^Everything works/);
    expect(String((f.mock.calls[0] as unknown as [string])[0])).toContain('streamGenerateContent?alt=sse');
    expect(String((f.mock.calls[1] as unknown as [string])[0])).toContain(':generateContent');
    const body = JSON.parse(String((f.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as { generationConfig: { maxOutputTokens: number } };
    expect(body.generationConfig.maxOutputTokens).toBeLessThanOrEqual(256 + 2048);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('slow start: streaming works but the first byte takes 25 s', async () => {
    vi.useFakeTimers();
    const f = vi.fn(async (url: string) => {
      if (url.includes('streamGenerateContent')) {
        await new Promise((res) => setTimeout(res, 25_000));
        return sseRes([gem('OK', 'STOP')]);
      }
      return okJson();
    });
    const p = run(f);
    await vi.advanceTimersByTimeAsync(26_000);
    const r = await p;
    expect(r.stream.firstByteS).toBe(25);
    expect(isSlowRightNow(r.stream)).toBe(true);
    expect(r.verdict).toBe('Streaming works but the model takes 25 s to start: choose a faster model (a "lite", "flash" or "mini" one).');
  });

  it('stream silent (headers, no bytes) but non-stream works', async () => {
    vi.useFakeTimers();
    const l = live();
    const f = vi.fn(async (url: string) => (url.includes('streamGenerateContent') ? l.res : okJson()));
    const p = run(f);
    await vi.advanceTimersByTimeAsync(31_000);
    const r = await p;
    expect(r.stream).toMatchObject({ ok: false, timedOut: true, bytes: 0, headersS: 0 });
    expect(r.plain.ok).toBe(true);
    expect(r.verdict).toContain('Non-streaming works but streaming gives no bytes');
  });

  it('stream works, non-stream fails: not a problem for planning', async () => {
    const f = vi.fn(async (url: string) => (url.includes('streamGenerateContent') ? sseRes([gem('OK', 'STOP')]) : new Response('{"error":{"message":"boom"}}', { status: 500 })));
    const r = await run(f);
    expect(r.verdict).toContain('Streaming works');
    expect(r.verdict).toContain('this is not a problem for planning');
  });

  it('both time out: the provider did not answer within N seconds', async () => {
    vi.useFakeTimers();
    const f = vi.fn(async (_u: string, init?: RequestInit) => silent(init));
    const p = run(f);
    await vi.advanceTimersByTimeAsync(70_000);
    const r = await p;
    expect(r.verdict).toBe('The provider did not answer within 30 seconds, with or without streaming. The model may be overloaded or too slow: choose another model, or try again later.');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('both fail with a refused key: says so, without the key', async () => {
    const f = vi.fn(async () => new Response(`{"error":{"message":"API key not valid ${KEY}"}}`, { status: 400 }));
    const r = await run(f);
    expect(r.verdict).toContain('did not accept the request');
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('a reply cut at the token cap still counts as an answer', async () => {
    const f = vi.fn(async (url: string) => (url.includes('streamGenerateContent') ? sseRes([gem('O', 'MAX_TOKENS')]) : jsonRes({ candidates: [{ content: { parts: [{ text: 'O' }] }, finishReason: 'MAX_TOKENS' }] })));
    const r = await run(f);
    expect(r.stream.ok && r.plain.ok).toBe(true);
  });

  it('cancel rejects as aborted', async () => {
    const ctl = new AbortController();
    const f = vi.fn(async (_u: string, init?: RequestInit) => silent(init));
    const p = run(f, { signal: ctl.signal }).catch((e: unknown) => e);
    await Promise.resolve();
    ctl.abort();
    expect(((await p) as AiProviderError).kind).toBe('aborted');
  });

  it('verdictFor: auth and network wording', () => {
    const fail = (kind: string, message: string): ProbeResult => ({ endpoint: 'stream', ok: false, headersS: null, firstByteS: null, totalS: 1, status: null, bytes: 0, errorKind: kind, errorMessage: message, timedOut: false });
    expect(verdictFor(fail('network', ''), { ...fail('network', ''), endpoint: 'non-stream' })).toContain('Could not reach the provider');
    expect(verdictFor(fail('model_unavailable', 'gone'), fail('model_unavailable', 'gone'))).toContain('does not offer this model');
  });
});

describe('technical details in Spanish', () => {
  it('seconds carry the Spanish decimal comma, not a fixed point', () => {
    registerCatalog('es', esAi);
    setLocale('es');
    try {
      const a = { ...newAttempt({ stage: 'route', model: 'm', endpoint: 'e', requestChars: 1, maxOutputTokens: 1, thinkingLevel: null, firstByteLimitMs: 1 } as never), headersMs: 1234, firstByteMs: 2500, lastByteMs: 9000, endedMs: 9100 };
      const text = formatAttempt(a, 0, 1);
      expect(text).toContain('pedido enviado 0,0 s; encabezados de la respuesta 1,2 s; primer byte del cuerpo 2,5 s; último byte 9,0 s; fin 9,1 s');
    } finally {
      setLocale('en');
    }
  });
});
