// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { providerById } from '../src/data/aiProviders';
import { requestQuestions } from '../src/modules/ai/questions';
import { errorOf, router, streamOf } from './helpers/aiStaged';

// The questions stage is optional but no longer fails on the first 503: one retry, then the model chain.

const KEY = 'AIzaSyFAKEKEYFORTESTS_1234567890abcdef';
const gemini = providerById('gemini')!;
const BASE = { prompt: 'Food and temples', days: 5, style: 'balanced' as const, startDate: '2026-04-01' };

afterEach(() => vi.useRealTimers());

describe('questions stage: overload', () => {
  const OK = { questions: [{ id: 'who', text: 'Who travels?', type: 'single', options: ['Solo', 'Couple'] }] };
  const modelOf = (url: string): string => /models\/([^:/?]+)/.exec(url)?.[1] ?? '';

  /** Starts the call, attaches the handlers first, then moves the clock (no unhandled rejection). */
  async function run(r: ReturnType<typeof router>, extra: Partial<Parameters<typeof requestQuestions>[0]> = {}) {
    vi.useFakeTimers();
    const events: string[] = [];
    const p = requestQuestions({
      provider: gemini,
      apiKey: KEY,
      model: 'gemini-a',
      request: BASE,
      fetchImpl: r.fetch,
      random: () => 0.5,
      onRetry: (i) => events.push(`retry${i.retry}of${i.of}:${i.delayMs}`),
      onFallback: (i) => events.push(`fallback:${i.to}`),
      ...extra,
    });
    const settled = p.then(
      (v) => v,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    return { out: await settled, events };
  }

  it('a 503 is retried once after the first backoff step and then succeeds', async () => {
    const r = router({ questions: (_c, n) => (n === 1 ? errorOf(503, 'The model is overloaded') : streamOf(OK)) });
    const { out, events } = await run(r);
    expect(out).toMatchObject({ ok: true });
    expect(r.calls).toHaveLength(2);
    expect(events).toEqual(['retry1of1:2000']);
  });

  it('a transient 429 gets the same single retry', async () => {
    const r = router({ questions: (_c, n) => (n === 1 ? errorOf(429, 'Resource exhausted, try again', { 'retry-after': '3' }) : streamOf(OK)) });
    const { out } = await run(r);
    expect(out).toMatchObject({ ok: true });
    expect(r.calls).toHaveLength(2);
  });

  it('a stage that stays overloaded falls back to the next model, once', async () => {
    const r = router({ questions: (c) => (modelOf(c.url) === 'gemini-b' ? streamOf(OK) : errorOf(503, 'overloaded')) });
    const { out, events } = await run(r, { fallbackModels: ['gemini-b'] });
    expect(out).toMatchObject({ ok: true });
    expect(r.calls.map((c) => modelOf(c.url))).toEqual(['gemini-a', 'gemini-a', 'gemini-b']);
    expect(events).toEqual(['retry1of1:2000', 'fallback:gemini-b']);
  });

  it('still overloaded everywhere: skips with a clear reason instead of throwing', async () => {
    const r = router({ questions: () => errorOf(503, 'overloaded') });
    const { out } = await run(r, { fallbackModels: ['gemini-b'] });
    expect(out).toMatchObject({ ok: false, reason: 'the provider is too busy right now' });
    expect(r.calls).toHaveLength(3);
  });

  it('a hard error is not retried', async () => {
    const r = router({ questions: () => errorOf(500, 'boom') });
    const { out } = await run(r, { fallbackModels: ['gemini-b'] });
    expect(out).toMatchObject({ ok: false, reason: 'the provider could not answer them' });
    expect(r.calls).toHaveLength(1);
  });
});
