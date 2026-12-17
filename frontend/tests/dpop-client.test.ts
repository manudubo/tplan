// Roadmap ficha 04: api/client.ts adds a DPoP proof to authenticated calls only with VITE_FEATURE_DPOP on, and a proof
// that cannot be made never stops the call.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('access-token'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  revalidateSession: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));
const dpopHeaderFor = vi.fn<(m: string, u: string, t: string) => Promise<string | null>>();
vi.mock('@/auth/dpop', () => ({ dpopHeaderFor: (m: string, u: string, t: string) => dpopHeaderFor(m, u, t) }));

import { getMyTrips, getPublicTrip } from '@/api/client';

const ok = () => new Response(JSON.stringify({ success: true, data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
const headersOf = (i = 0) => (vi.mocked(fetch).mock.calls[i]![1] as RequestInit).headers as Record<string, string>;

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => ok()));
  dpopHeaderFor.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('DPoP header on API calls', () => {
  it('off (default): no proof is asked for and no header is sent', async () => {
    await getMyTrips();
    expect(dpopHeaderFor).not.toHaveBeenCalled();
    expect(headersOf()['DPoP']).toBeUndefined();
    expect(headersOf()['Authorization']).toBe('Bearer access-token');
  });

  it('on: the proof is for this method, this absolute URL and this token; the scheme stays Bearer', async () => {
    vi.stubEnv('VITE_FEATURE_DPOP', 'true');
    dpopHeaderFor.mockResolvedValue('proof.jws.value');
    await getMyTrips();
    expect(dpopHeaderFor).toHaveBeenCalledTimes(1);
    const [method, url, token] = dpopHeaderFor.mock.calls[0]!;
    expect(method).toBe('GET');
    expect(url).toMatch(/^https?:\/\/[^/]+\/.*\/trips$/);
    expect(token).toBe('access-token');
    expect(headersOf()['DPoP']).toBe('proof.jws.value');
    expect(headersOf()['Authorization']).toBe('Bearer access-token');
  });

  it('on: a proof that could not be made leaves the call as it was', async () => {
    vi.stubEnv('VITE_FEATURE_DPOP', 'true');
    dpopHeaderFor.mockResolvedValue(null);
    await getMyTrips();
    expect(headersOf()['DPoP']).toBeUndefined();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it('on: an unauthenticated call (a public trip) gets no proof', async () => {
    vi.stubEnv('VITE_FEATURE_DPOP', 'true');
    dpopHeaderFor.mockResolvedValue('proof');
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ success: true, data: { id: 1 } }), { status: 200 }));
    await getPublicTrip('slug').catch(() => undefined);
    expect(dpopHeaderFor).not.toHaveBeenCalled();
  });
});
