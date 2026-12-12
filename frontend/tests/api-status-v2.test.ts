import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('mock-token'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  login: vi.fn().mockResolvedValue(undefined),
  revalidateSession: vi.fn().mockResolvedValue(true),
  expireSession: vi.fn(),
  getAuthStatus: vi.fn().mockReturnValue('authenticated'),
}));
vi.mock('@/auth/authStatusUI', () => ({ showSessionEndedNotice: vi.fn(), showSessionDoubtNotice: vi.fn() }));

import { getMe } from '@/api/client';

// BE-08 phase A (docs/api/status-codes-transition.md): until the backend turns API_STATUS_V2 on, and for as long as an
// old service worker may still serve this bundle after, every client in the repo reads the old and the new status alike.

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

afterEach(() => { vi.restoreAllMocks(); });

describe('point 4: GET /users/me is 201 on the provisioning call today, 200 with API_STATUS_V2', () => {
  it.each([201, 200])('getMe reads the same user from a %i', async (status) => {
    const user = { id: 1, email: 'a@example.com', onboarding: { is_new: true } };
    vi.spyOn(global, 'fetch').mockResolvedValue(json(status, { success: true, data: user }));
    await expect(getMe()).resolves.toEqual(user);
  });
});
