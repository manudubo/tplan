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

describe('point 6: an invalid reorder is 400 invalid_order today; 409 ordering_mismatch or 422 invalid_order with API_STATUS_V2', async () => {
  const { ApiError } = await import('@/api/client');
  const { isOrderingMismatch } = await import('@/api/statusCompat');
  const { classifyError } = await import('@/pages/trip-edit/saveQueue');

  const old = new ApiError(400, 'invalid_order', 'ordered_ids must list every activity of the day exactly once');
  const changed = new ApiError(409, 'ordering_mismatch', 'The places of this day changed since this order was made. Reload and try again.');
  const repeated = new ApiError(422, 'invalid_order', 'ordered_ids lists a place more than once');

  it('the shared check reads the three answers alike, and no other 400, 409 or 422', () => {
    for (const e of [old, changed, repeated]) expect(isOrderingMismatch(e)).toBe(true);
    expect(isOrderingMismatch(new ApiError(409, 'stale_trip'))).toBe(false);
    expect(isOrderingMismatch(new ApiError(422, 'validation_error'))).toBe(false);
    expect(isOrderingMismatch(new ApiError(400, 'invalid_id'))).toBe(false);
  });

  it('the editor queue gives the three the same permanent answer: the day changed elsewhere, reload', () => {
    const answers = [old, changed, repeated].map((e) => classifyError(e));
    expect(answers[0]).toEqual({ kind: 'permanent', message: 'This trip changed elsewhere. Reload to see the latest.' });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });
});

describe('point 8: pages are opt-in; the app asks for whole lists and reads them as before', async () => {
  const { getMyTrips } = await import('@/api/client');

  it('getMyTrips sends no limit or cursor, so the answer stays the whole list under API_STATUS_V2 too', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(json(200, { success: true, data: [{ id: 2 }, { id: 1 }] }));
    await expect(getMyTrips()).resolves.toEqual([{ id: 2 }, { id: 1 }]);
    const url = String(fetch.mock.calls[0]![0]);
    expect(url).not.toMatch(/[?&](limit|cursor)=/);
  });
});
