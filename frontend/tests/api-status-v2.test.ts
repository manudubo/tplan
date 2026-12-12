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

describe('point 7: a stale If-Match is 409 stale_trip today, 412 with the same code under API_STATUS_V2', async () => {
  const { ApiError } = await import('@/api/client');
  const { isStaleTrip } = await import('@/api/statusCompat');
  const { classifyError: editorClassify, isConflict } = await import('@/pages/trip-edit/saveQueue');
  const { classifyError: queueClassify } = await import('@/modules/changeQueue/send');
  const { budgetServerMessage } = await import('@/pages/trip-edit/views/budgetView');
  const { deleteTripErrorMessage } = await import('@/modules/deleteTripDialog');

  const MESSAGE = 'Someone else changed this trip. Reload to see their changes.';
  const old = new ApiError(409, 'stale_trip', MESSAGE);
  const v2 = new ApiError(412, 'stale_trip', MESSAGE);

  it('the shared check reads both, and no other 409 as stale', () => {
    expect(isStaleTrip(old)).toBe(true);
    expect(isStaleTrip(v2)).toBe(true);
    expect(isStaleTrip(new ApiError(409, 'idempotency_in_progress'))).toBe(false);
    expect(isStaleTrip(new ApiError(400, 'invalid_if_match'))).toBe(false);
  });

  it('the editor queue (and its replay of the device outbox) treats both as the same conflict, never retried', () => {
    expect(editorClassify(v2)).toEqual(editorClassify(old));
    expect(editorClassify(v2).kind).toBe('permanent');
    expect(isConflict(old)).toBe(true);
    expect(isConflict(v2)).toBe(true);
  });

  it('the offline change queue sorts both as a conflict on an update', () => {
    const entry = { kind: 'activity.update' as const };
    expect(queueClassify(old, entry)).toEqual({ kind: 'conflict', status: 409, code: 'stale_trip' });
    expect(queueClassify(v2, entry)).toEqual({ kind: 'conflict', status: 412, code: 'stale_trip' });
  });

  it('the budget view and the delete dialog say the same sentence for both', () => {
    expect(budgetServerMessage(v2)).toBe(budgetServerMessage(old));
    expect(deleteTripErrorMessage(v2)).toBe(deleteTripErrorMessage(old));
  });
});
