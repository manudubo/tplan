import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('mock-token'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  login: vi.fn().mockResolvedValue(undefined),
  revalidateSession: vi.fn().mockResolvedValue(true),
  expireSession: vi.fn(),
  getAuthStatus: vi.fn().mockReturnValue('authenticated'),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));

import { ApiError, EMAIL_NOT_VERIFIED_EVENT, request } from '@/api/client';
import { authPost } from '@/api/authFlows';

// RFC 9457 phase 0 (docs/api/README.md): the API answers errors as application/problem+json with the members the app
// read before. The same file the backend checks against its real routes (backend/src/http/error-contract.test.ts):
// here each answer goes through api/client.ts unchanged, and the app must get what it got before.
interface Case {
  id: string;
  status: number;
  /** BE-08: the status with API_STATUS_V2 on, when it differs. */
  statusV2?: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
  nonEmpty?: string[];
  numbers?: string[];
  frontend: { code: string; message: string; issues: number; retryAfterSec: number | null };
}
const contract = JSON.parse(readFileSync(join(__dirname, '../../contracts/api-problems.json'), 'utf8')) as {
  contentType: string;
  cases: Case[];
};

/** The answer as the server sends it: placeholders filled, one sample issue, 42 seconds. */
function answer(c: Case, status = c.status): Response {
  const body: Record<string, unknown> = { ...JSON.parse(JSON.stringify(c.body).replace(/\{(trip|dest)\}/g, '7')), status };
  for (const m of c.nonEmpty ?? []) body[m] = [{ path: 'name', code: 'too_small', params: { minimum: 1, type: 'string' }, message: 'x' }];
  for (const m of c.numbers ?? []) body[m] = 42;
  const headers: Record<string, string> = { 'Content-Type': contract.contentType };
  for (const [h, v] of Object.entries(c.headers ?? {})) headers[h] = v === '<seconds>' ? '42' : v;
  return new Response(JSON.stringify(body), { status, headers });
}

afterEach(() => { vi.restoreAllMocks(); });

describe('api/client.ts reads application/problem+json errors as before', () => {
  it.each(contract.cases.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    vi.spyOn(global, 'fetch').mockResolvedValue(answer(c));
    const heard = vi.fn();
    window.addEventListener(EMAIL_NOT_VERIFIED_EVENT, heard);
    const err = await request('/x').then(() => null, (e: unknown) => e);
    window.removeEventListener(EMAIL_NOT_VERIFIED_EVENT, heard);

    expect(err).toBeInstanceOf(ApiError);
    const e = err as ApiError;
    expect(e.status).toBe(c.status);
    expect(e.code).toBe(c.frontend.code);
    expect(e.message).toBe(c.frontend.message);
    expect(e.issues).toHaveLength(c.frontend.issues);
    expect(e.retryAfterSec).toBe(c.frontend.retryAfterSec);
    expect(heard).toHaveBeenCalledTimes(c.frontend.code === 'email_not_verified' ? 1 : 0);
  });

  // BE-08 phase A: the same answer with the status of API_STATUS_V2 reads as the same code and message.
  it.each(contract.cases.filter((c) => c.statusV2 !== undefined).map((c) => [c.id, c] as const))('%s with API_STATUS_V2', async (_id, c) => {
    vi.spyOn(global, 'fetch').mockResolvedValue(answer(c, c.statusV2));
    const e = (await request('/x').then(() => null, (err: unknown) => err)) as ApiError;
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(c.statusV2);
    expect(e.code).toBe(c.frontend.code);
    expect(e.message).toBe(c.frontend.message);
  });

  it('the code flows (api/authFlows.ts) read the code and the wait from a problem too', async () => {
    const limited = contract.cases.find((c) => c.id === 'rateLimited')!;
    vi.spyOn(global, 'fetch').mockResolvedValue(answer(limited));
    const r = await authPost('/auth/x', {}, false);
    expect(r).toMatchObject({ status: 429, ok: false, error: 'rate_limited', retryAfter: 42 });
  });
});
