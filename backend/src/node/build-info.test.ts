import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { appCommit } from './build-info';
import app from '../index';

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('deployed commit (annex 14)', () => {
  it('reads APP_COMMIT, and anything that is not a commit is "unknown"', () => {
    expect(appCommit({ APP_COMMIT: SHA })).toBe(SHA);
    expect(appCommit({ APP_COMMIT: ` ${SHA.toUpperCase()} ` })).toBe(SHA);
    for (const bad of [undefined, '', 'main', 'abc', '<x>', `${SHA}00`]) expect(appCommit({ APP_COMMIT: bad })).toBe('unknown');
  });

  it('the start log line carries it', () => {
    const server = readFileSync(resolve(__dirname, '../server.ts'), 'utf8');
    expect(server).toMatch(/'server listening', \{ \.\.\.describeConfig\(config\), commit: appCommit\(process\.env\) \}/);
  });

  it('the API does not serve it (SEC-24): /api/health names no version or commit', async () => {
    const res = await app.request('/api/health', {}, { APP_COMMIT: SHA } as never);
    const body = await res.text();
    expect(body).not.toContain(SHA);
    expect([...res.headers.keys()].filter((h) => /version|commit|revision/i.test(h))).toEqual([]);
  });
});
