// Round 3 item 2: the editor offers "Ask AI" only when GET /agent/status answers 200. A 404 (agent off) is kept for the
// tab; a failure that says nothing (network, 401, 403, 5xx) is not kept, so the next page asks again. Never rejects.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('fake'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  revalidateSession: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));

import { ApiError, getAgentStatus } from '@/api/client';
import { AGENT_STATUS_KEY, clearUserStorage } from '@/auth/clientState';
import { __resetAgentAvailabilityForTests, agentAvailable, markAgentUnavailable, type AvailabilityDeps } from '@/pages/trip-edit/agent/availability';

const ON = { available: true as const, providers: ['gemini' as const], max_request_chars: 1500 };

function deps(probe: AvailabilityDeps['probe']): AvailabilityDeps {
  return { probe, storage: () => window.sessionStorage };
}

beforeEach(() => {
  __resetAgentAvailabilityForTests();
  window.sessionStorage.clear();
});

describe('agentAvailable', () => {
  it('200: available, asked once per tab and account (memory, then sessionStorage)', async () => {
    const probe = vi.fn().mockResolvedValue(ON);
    expect(await agentAvailable('sub-1', deps(probe))).toBe(true);
    expect(await agentAvailable('sub-1', deps(probe))).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(JSON.parse(window.sessionStorage.getItem(AGENT_STATUS_KEY)!)).toEqual({ a: 'sub-1', v: true });
    __resetAgentAvailabilityForTests(); // a new page in the same tab
    expect(await agentAvailable('sub-1', deps(probe))).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('404: off, and kept as off for the tab', async () => {
    const probe = vi.fn().mockRejectedValue(new ApiError(404, 'not_found'));
    expect(await agentAvailable('sub-1', deps(probe))).toBe(false);
    __resetAgentAvailabilityForTests();
    expect(await agentAvailable('sub-1', deps(probe))).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a network failure', new TypeError('Failed to fetch')],
    ['a 403 (e-mail not verified)', new ApiError(403, 'email_not_verified')],
    ['a 503', new ApiError(503, 'service_unavailable')],
  ])('%s: not offered now, asked again on the next page', async (_name, failure) => {
    const probe = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(ON);
    expect(await agentAvailable('sub-1', deps(probe))).toBe(false);
    expect(window.sessionStorage.getItem(AGENT_STATUS_KEY)).toBeNull();
    __resetAgentAvailabilityForTests();
    expect(await agentAvailable('sub-1', deps(probe))).toBe(true);
  });

  it('another account in the same tab asks again; no account is never available', async () => {
    const probe = vi.fn().mockResolvedValueOnce(ON).mockRejectedValueOnce(new ApiError(404, 'not_found'));
    expect(await agentAvailable('sub-1', deps(probe))).toBe(true);
    __resetAgentAvailabilityForTests();
    expect(await agentAvailable('sub-2', deps(probe))).toBe(false);
    expect(await agentAvailable(undefined, deps(probe))).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('two callers at once share one request', async () => {
    const probe = vi.fn().mockResolvedValue(ON);
    const [a, b] = await Promise.all([agentAvailable('sub-1', deps(probe)), agentAvailable('sub-1', deps(probe))]);
    expect([a, b]).toEqual([true, true]);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('a run that found the agent gone turns the entry point off for the tab', async () => {
    const probe = vi.fn().mockResolvedValue(ON);
    expect(await agentAvailable('sub-1', deps(probe))).toBe(true);
    markAgentUnavailable('sub-1', deps(probe));
    expect(await agentAvailable('sub-1', deps(probe))).toBe(false);
  });

  it('sign-out clears the kept answer with the rest of the tab state', async () => {
    await agentAvailable('sub-1', deps(vi.fn().mockResolvedValue(ON)));
    clearUserStorage();
    expect(window.sessionStorage.getItem(AGENT_STATUS_KEY)).toBeNull();
  });
});

describe('getAgentStatus', () => {
  it('GETs /agent/status with the session and no key header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, data: ON }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      expect(await getAgentStatus()).toEqual(ON);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(String(url)).toMatch(/\/agent\/status$/);
      expect((init as RequestInit).method ?? 'GET').toBe('GET');
      expect(((init as RequestInit).headers as Record<string, string>)['X-AI-Key']).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
