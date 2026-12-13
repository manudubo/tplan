// Planner agent client (item 15): the person's key goes only in the X-AI-Key header of the run request, never in the
// URL or the body, and never on any other request; accepting sends no key at all.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('fake'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  revalidateSession: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));

import { ApiError, acceptAgentProposal, getMyTrips, runPlannerAgent } from '@/api/client';

const KEY = 'sk-FAKE-client-key-0123456789';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const sent = (i = 0) => {
  const [url, init] = vi.mocked(fetch).mock.calls[i]!;
  return { url: String(url), init: init as RequestInit, headers: (init as RequestInit).headers as Record<string, string> };
};

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe('runPlannerAgent', () => {
  it('POSTs the request with the key only in X-AI-Key', async () => {
    vi.mocked(fetch).mockResolvedValue(json(201, { success: true, data: { run: { id: 7 }, proposal: null } }));
    const out = await runPlannerAgent(42, { provider: 'gemini', request: 'Mejorá el día 1' }, KEY);
    expect(out.run.id).toBe(7);
    const { url, init, headers } = sent();
    expect(url).toMatch(/\/agent\/trips\/42\/runs$/);
    expect(init.method).toBe('POST');
    expect(headers['X-AI-Key']).toBe(KEY);
    expect(headers['Authorization']).toBe('Bearer fake');
    expect(url).not.toContain(KEY);
    expect(String(init.body)).not.toContain(KEY);
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'gemini', request: 'Mejorá el día 1' });
  });

  it('keeps the status and code of a refusal, and sends no key on the next request', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json(502, { code: 'ai_provider_error', error: 'The model provider refused or failed the request' }))
      .mockResolvedValueOnce(json(200, { success: true, data: [] }));
    const err = await runPlannerAgent(42, { provider: 'openai', request: 'x' }, KEY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(502);
    expect((err as ApiError).code).toBe('ai_provider_error');
    await getMyTrips();
    expect(sent(1).headers['X-AI-Key']).toBeUndefined();
  });
});

describe('the reason of a provider refusal', () => {
  it('keeps a bare-word reason (auth, rate_limit) and drops anything else', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json(502, { code: 'ai_provider_error', reason: 'auth', run_id: 4 }))
      .mockResolvedValueOnce(json(502, { code: 'ai_provider_error', reason: '<b>not a word</b>' }));
    const auth = (await runPlannerAgent(42, { provider: 'gemini', request: 'x' }, KEY).catch((e: unknown) => e)) as ApiError;
    expect(auth.reason).toBe('auth');
    const odd = (await runPlannerAgent(42, { provider: 'gemini', request: 'x' }, KEY).catch((e: unknown) => e)) as ApiError;
    expect(odd.reason).toBeNull();
  });
});

describe('acceptAgentProposal', () => {
  it('POSTs the accept with no key and no body', async () => {
    vi.mocked(fetch).mockResolvedValue(json(200, { success: true, data: { proposal: { id: 3, status: 'accepted' }, applied: [] } }));
    const out = await acceptAgentProposal(3);
    expect(out.proposal.status).toBe('accepted');
    const { url, init, headers } = sent();
    expect(url).toMatch(/\/agent\/proposals\/3\/accept$/);
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(headers['X-AI-Key']).toBeUndefined();
  });

  it('surfaces a stale proposal as a 409 stale_trip', async () => {
    vi.mocked(fetch).mockResolvedValue(json(409, { code: 'stale_trip', error: 'The trip changed since this proposal' }));
    const err = await acceptAgentProposal(3).catch((e: unknown) => e);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).code).toBe('stale_trip');
  });
});
