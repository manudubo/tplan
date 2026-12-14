// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { runLiveCheck } from '../scripts/aiLiveCheck';
import { errorOf, outlineOf, pieceFor, router, stop, streamOf } from './helpers/aiStaged';

// The opt-in live check, run here against a fake provider: exit codes, and that it prints only numbers and codes.

const KEY = 'YOUR_KEY_HERE_for_tests';
const ROUTE = outlineOf([stop('Tokyo', '2026-04-01', '2026-04-04'), stop('Kyoto', '2026-04-04', '2026-04-10')], 'Secret Trip Title');
const QUESTIONS = { questions: [{ id: 'who', text: 'Who is travelling secretly?', type: 'single', options: ['Solo', 'Couple'] }] };
const HOTELS = { options: [{ name: 'Hotel Alpha Unique', why: 'Unique reason text', area: 'Unique area' }] };

function clock(): () => number {
  let t = 0;
  return () => (t += 250);
}

async function run(env: Record<string, string>, r: ReturnType<typeof router>) {
  const lines: string[] = [];
  const code = await runLiveCheck({ env, fetchImpl: r.fetch, now: clock(), today: '2026-03-02', retryDelaysMs: [], out: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}

function fake(overrides: Parameters<typeof router>[0] = {}) {
  return router({
    questions: () => streamOf(QUESTIONS),
    route: () => streamOf(ROUTE),
    'stop details': (c) => streamOf(pieceFor(c)),
    'hotel suggestions': () => streamOf(HOTELS),
    ...overrides,
  });
}

describe('ai-live-check', () => {
  it('without a key it exits 2, says so and makes no request', async () => {
    const f = vi.fn();
    const lines: string[] = [];
    const code = await runLiveCheck({ env: {}, fetchImpl: f as unknown as typeof fetch, out: (l) => lines.push(l) });
    expect(code).toBe(2);
    expect(f).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('AI_LIVE_KEY is not set');
  });

  it('refuses an unknown provider or a bad day count with exit 2 and no request', async () => {
    const r = fake();
    expect((await run({ AI_LIVE_KEY: KEY, AI_LIVE_PROVIDER: 'nope' }, r)).code).toBe(2);
    expect((await run({ AI_LIVE_KEY: KEY, AI_LIVE_DAYS: '99' }, r)).code).toBe(2);
    expect(r.calls).toHaveLength(0);
  });

  it('AI_LIVE_LANG: rejects an unknown value; es asks every stage for Spanish and prints only a count', async () => {
    const r0 = fake();
    expect((await run({ AI_LIVE_KEY: KEY, AI_LIVE_LANG: 'fr' }, r0)).code).toBe(2);
    expect(r0.calls).toHaveLength(0);
    const en = fake();
    const a = await run({ AI_LIVE_KEY: KEY }, en);
    expect(en.calls.every((c) => !c.system.includes('Argentine voseo'))).toBe(true);
    expect(a.text).not.toContain('Language es');
    const es = fake();
    const b = await run({ AI_LIVE_KEY: KEY, AI_LIVE_LANG: 'es' }, es);
    expect(b.code).toBe(0);
    expect(es.calls.length).toBeGreaterThan(3);
    expect(es.calls.every((c) => c.system.includes('Argentine voseo'))).toBe(true);
    expect(b.text).toMatch(/Language es: \d+ of \d+ activity tips look Spanish/);
  });

  it('runs the whole flow, exits 0, and prints only numbers and codes: no key, no prompt, no answer text', async () => {
    const r = fake();
    const { code, text } = await run({ AI_LIVE_KEY: KEY, AI_LIVE_DAYS: '10' }, r);
    expect(code).toBe(0);
    expect(text).toContain('Verdict: OK: assembled with no error');
    expect(text).toMatch(/Request questions #1 \(.+\): first byte \d+\.\d s, total \d+\.\d s, HTTP 200/);
    expect(text).toMatch(/Request stop details #2/);
    expect(text).toContain('Request hotel suggestions #1');
    expect(text).toContain('Stops: 2 done, 0 failed, of 2');
    expect(text).toMatch(/Trip: 2 destinations, \d+ days, \d+ activities/);
    expect(text).toContain('Retries: 0. Fallback hops: 0.');
    // Never the key, the request text or anything the model said.
    for (const secret of [KEY, 'Secret Trip Title', 'Who is travelling secretly', 'Hotel Alpha Unique', 'Unique reason', 'Tokyo sight', 'food and culture']) {
      expect(text, secret).not.toContain(secret);
    }
    // The flow used the mini hotel request once and asked for details per stop.
    expect(r.of('hotel suggestions')).toHaveLength(1);
    expect(r.of('stop details').length).toBeGreaterThanOrEqual(2);
    expect(r.calls.every((c) => !c.url.includes(KEY) && !c.body.includes(KEY))).toBe(true);
  });

  it('exits 1 when a stop fails (partial) and when the route is unusable', async () => {
    const partial = fake({ 'stop details': (c) => (c.user.includes('This stop: Kyoto') ? errorOf(500, 'down') : streamOf(pieceFor(c))) });
    const a = await run({ AI_LIVE_KEY: KEY }, partial);
    expect(a.code).toBe(1);
    expect(a.text).toContain('Verdict: PARTIAL');
    expect(a.text).toContain('Stops: 1 done, 1 failed, of 2');
    expect(a.text).not.toContain('down');

    const badRoute = fake({ route: () => streamOf({ name: 'x', stops: [] }) });
    const b = await run({ AI_LIVE_KEY: KEY }, badRoute);
    expect(b.code).toBe(1);
    expect(b.text).toContain('Verdict: FAILED');
  });

  it('exits 1 with the error kind only when the provider refuses the key', async () => {
    const r = fake({ questions: () => errorOf(401, 'bad key secret-detail'), route: () => errorOf(401, 'bad key secret-detail') });
    const { code, text } = await run({ AI_LIVE_KEY: KEY }, r);
    expect(code).toBe(1);
    expect(text).toContain('provider error (auth)');
    expect(text).not.toContain('secret-detail');
  });
});
