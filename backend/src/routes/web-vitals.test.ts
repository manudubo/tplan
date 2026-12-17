import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, testEnv } from '../test-utils/db';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { __setLogSinkForTests, getMinLogLevel, setMinLogLevel } from '../observability/logger';
import { WEB_VITALS_NAV, WEB_VITALS_PAGES, webVitalsBeaconEnabled } from './web-vitals';

// Field Web Vitals beacon (docs/practices/web-vitals-budgets.md): off unless WEB_VITALS_BEACON_ENABLED, closed schema,
// bounded numbers, logged as one line with the closed fields only, no table, rate limited. Real app, no auth mock.

const on = () => testEnv({ WEB_VITALS_BEACON_ENABLED: 'true' });
const post = (body: unknown, env = on(), headers: Record<string, string> = {}) => call('POST', '/api/web-vitals', { body, env, headers });
const valid = { page: 'dashboard', nav: 'navigate', lcp: 2140, fcp: 900, ttfb: 120, inp: 96, cls: 0.0423 };

/** Captures the log lines at info (the test setup writes only warnings and up). */
function captureLogs(): { lines: Array<Record<string, unknown>>; restore: () => void } {
  const lines: Array<Record<string, unknown>> = [];
  const level = getMinLogLevel();
  setMinLogLevel('info');
  const restoreSink = __setLogSinkForTests((_level, line) => { lines.push(JSON.parse(line) as Record<string, unknown>); });
  return { lines, restore: () => { restoreSink(); setMinLogLevel(level); } };
}
const samples = (lines: Array<Record<string, unknown>>) => lines.filter((l) => l['event'] === 'webvitals.sample');

afterEach(() => __setRateLimitingEnabledForTests(false));
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

describe('POST /api/web-vitals: off by default', () => {
  it('answers the plain 404 when the flag is unset or anything but true/1, and logs nothing', async () => {
    const logs = captureLogs();
    try {
      for (const env of [testEnv(), testEnv({ WEB_VITALS_BEACON_ENABLED: 'false' }), testEnv({ WEB_VITALS_BEACON_ENABLED: 'yes please' })]) {
        const res = await post(valid, env);
        expect(res.status).toBe(404);
        expect(res.body['code']).toBe('not_found');
      }
      expect(samples(logs.lines)).toEqual([]);
    } finally {
      logs.restore();
    }
  });

  it('the flag reads true and 1 only', () => {
    expect(webVitalsBeaconEnabled({ WEB_VITALS_BEACON_ENABLED: ' TRUE ' })).toBe(true);
    expect(webVitalsBeaconEnabled({ WEB_VITALS_BEACON_ENABLED: '1' })).toBe(true);
    expect(webVitalsBeaconEnabled({ WEB_VITALS_BEACON_ENABLED: 'on' })).toBe(false);
    expect(webVitalsBeaconEnabled(undefined)).toBe(false);
  });
});

describe('POST /api/web-vitals: on', () => {
  it('204, no body, not cacheable, no cookie; one log line with the closed fields only', async () => {
    const logs = captureLogs();
    try {
      const raw = await (await import('../index')).default.request(
        '/api/web-vitals',
        { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'session=SECRETCOOKIE123', 'User-Agent': 'Mozilla/5.0 PrivateAgent', 'X-Forwarded-For': '203.0.113.9' }, body: JSON.stringify(valid) },
        on(),
      );
      expect(raw.status).toBe(204);
      expect(raw.headers.get('cache-control')).toBe('no-store');
      expect(raw.headers.get('set-cookie')).toBeNull();
      expect(await raw.text()).toBe('');
      const [line, ...more] = samples(logs.lines);
      expect(more).toEqual([]);
      const { level, ts, event, ...fields } = line!;
      expect([level, typeof ts, event]).toEqual(['info', 'string', 'webvitals.sample']);
      expect(fields).toEqual({ page: 'dashboard', nav: 'navigate', lcp: 2140, fcp: 900, ttfb: 120, inp: 96, cls: 0.0423 });
      for (const leak of ['SECRETCOOKIE123', 'PrivateAgent', '203.0.113.9']) expect(JSON.stringify(logs.lines), leak).not.toContain(leak);
    } finally {
      logs.restore();
    }
  });

  it('a sample with one metric is fine; one with none is accepted and not logged', async () => {
    const logs = captureLogs();
    try {
      expect((await post({ page: 'city', nav: 'back-forward', cls: 0 })).status).toBe(204);
      expect((await post({ page: 'trip', nav: 'reload' })).status).toBe(204);
      expect(samples(logs.lines)).toHaveLength(1);
      expect(samples(logs.lines)[0]).toMatchObject({ page: 'city', nav: 'back-forward', cls: 0 });
    } finally {
      logs.restore();
    }
  });

  it.each([
    ['an extra field (a path)', { ...valid, path: '/trip.html?tripId=11' }],
    ['an extra field (a user agent)', { ...valid, ua: 'Mozilla/5.0' }],
    ['an unknown page kind', { ...valid, page: '/dashboard.html' }],
    ['an unknown navigation type', { ...valid, nav: 'back_forward' }],
    ['a negative time', { ...valid, lcp: -1 }],
    ['a time over one minute', { ...valid, lcp: 60001 }],
    ['a fractional time', { ...valid, inp: 12.5 }],
    ['a CLS over 10', { ...valid, cls: 11 }],
    ['a string number', { ...valid, lcp: '2140' }],
    ['no page', { nav: 'navigate', lcp: 1 }],
  ])('422 for %s, and nothing is logged', async (_why, body) => {
    const logs = captureLogs();
    try {
      const res = await post(body);
      expect(res.status).toBe(422);
      expect(samples(logs.lines)).toEqual([]);
    } finally {
      logs.restore();
    }
  });

  it('413 for a body over 1 KB', async () => {
    const res = await call('POST', '/api/web-vitals', { rawBody: JSON.stringify({ ...valid, pad: 'x'.repeat(2000) }), env: on(), headers: { 'Content-Type': 'application/json' } });
    expect(res.status).toBe(413);
  });

  it('429 after 30 samples per client in 15 minutes', async () => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    const logs = captureLogs();
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 32; i++) statuses.push((await post(valid)).status);
      expect(statuses.filter((s) => s === 204)).toHaveLength(30);
      expect(statuses.slice(30)).toEqual([429, 429]);
      expect(samples(logs.lines)).toHaveLength(30);
    } finally {
      logs.restore();
    }
  });

  it('the closed lists are the ones the frontend sends', () => {
    expect([...WEB_VITALS_PAGES]).toEqual(['landing', 'dashboard', 'trip', 'trip-edit', 'profile', 'city', 'account', 'other']);
    expect([...WEB_VITALS_NAV]).toEqual(['navigate', 'reload', 'back-forward', 'prerender', 'other']);
  });
});
