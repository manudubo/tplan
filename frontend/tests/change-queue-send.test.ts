// @vitest-environment node
// WP-11: the requests the queue makes (the same ones the editor makes, plus Idempotency-Key on creates and If-Match on
// updates) and how each answer is sorted for the engine.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const request = vi.fn();
vi.mock('@/api/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/api/client')>();
  return { ...real, request: (...args: unknown[]) => request(...args) };
});

import { ApiError } from '@/api/client';
import { classifyError, fetchActivityRow, sendEntry } from '@/modules/changeQueue/send';
import type { OutboxEntry } from '@/modules/changeQueue/outbox';

const entry = (over: Partial<OutboxEntry>): OutboxEntry => ({
  v: 1, id: 'key-0000001', sub: 'u1', tripId: '7', seq: 1, kind: 'activity.create', target: { destId: '3', dayId: '4' },
  payload: { name: 'Ramen' }, ifMatch: null, base: null, name: 'Ramen', createdAt: 1, attempts: 0, nextAttemptAt: 0, state: 'pending', error: null, theirs: null, ...over,
});

beforeEach(() => request.mockReset());

describe('what is sent', () => {
  it('a place: POST to the day with the entry id as Idempotency-Key', async () => {
    request.mockResolvedValue({});
    await expect(sendEntry(entry({}))).resolves.toEqual({ kind: 'sent' });
    expect(request).toHaveBeenCalledWith('/trips/7/destinations/3/days/4/activities', { method: 'POST', body: { name: 'Ramen' }, auth: true, idempotencyKey: 'key-0000001' });
  });

  it('an expense: POST to the trip\'s expenses with the key', async () => {
    request.mockResolvedValue({});
    const body = { kind: 'actual', category: 'food', description: 'Food', amount_minor: 1500, currency: 'JPY', paid_on: '2026-03-02' };
    await sendEntry(entry({ kind: 'expense.create', target: {}, payload: body }));
    expect(request).toHaveBeenCalledWith('/trips/7/expenses', { method: 'POST', body, auth: true, idempotencyKey: 'key-0000001' });
  });

  it('a note: PATCH with the version the person saw as If-Match, and no Idempotency-Key', async () => {
    request.mockResolvedValue({});
    await sendEntry(entry({ kind: 'activity.update', target: { destId: '3', dayId: '4', actId: '9' }, payload: { notes: 'x' }, ifMatch: 6 }));
    expect(request).toHaveBeenCalledWith('/trips/7/destinations/3/days/4/activities/9', { method: 'PATCH', body: { notes: 'x' }, auth: true, ifMatch: 6 });
  });

  it('ids are encoded into the path', async () => {
    request.mockResolvedValue({});
    await sendEntry(entry({ tripId: '7/../x', target: { destId: 'a b', dayId: '4' } }));
    expect(request.mock.calls[0]![0]).toBe('/trips/7%2F..%2Fx/destinations/a%20b/days/4/activities');
  });
});

describe('how an answer is sorted', () => {
  const api = (status: number, code = 'x', retryAfterSec: number | null = null): ApiError => new ApiError(status, code, undefined, [], retryAfterSec);
  const create = { kind: 'activity.create' as const };
  const patch = { kind: 'activity.update' as const };

  it.each([
    [api(401, 'unauthorized'), create, { kind: 'auth' }],
    [api(409, 'idempotency_in_progress'), create, { kind: 'retry', status: 409, code: 'idempotency_in_progress', afterMs: 2000 }],
    [api(409, 'stale_trip'), patch, { kind: 'conflict', status: 409, code: 'stale_trip' }],
    [api(428, 'precondition_required'), patch, { kind: 'conflict', status: 428, code: 'precondition_required' }],
    [api(503, 'x'), create, { kind: 'retry', status: 503, code: 'x' }],
    [api(500, 'x'), patch, { kind: 'retry', status: 500, code: 'x' }],
    [api(429, 'rate', 30), create, { kind: 'retry', status: 429, code: 'rate', afterMs: 30000 }],
    [api(404, 'x'), create, { kind: 'failed', status: 404, code: 'x' }],
    [api(403, 'email_not_verified'), create, { kind: 'failed', status: 403, code: 'email_not_verified' }],
    [api(422, 'validation_error'), create, { kind: 'failed', status: 422, code: 'validation_error' }],
    [api(422, 'idempotency_key_reused'), create, { kind: 'failed', status: 422, code: 'idempotency_key_reused' }],
    [new TypeError('Failed to fetch'), create, { kind: 'retry', status: 0, code: 'network' }],
    [new DOMException('aborted', 'AbortError'), patch, { kind: 'retry', status: 0, code: 'network' }],
  ])('%s', (err, e, expected) => {
    expect(classifyError(err, e)).toEqual(expected);
  });

  it('a 409 on a create is never a conflict (a create has no version to collide with)', () => {
    expect(classifyError(api(409, 'stale_trip'), create)).toMatchObject({ kind: 'failed' });
  });
});

describe('the row the server holds now', () => {
  const act = entry({ kind: 'activity.update', target: { destId: '3', dayId: '4', actId: '9' } });

  it('finds the activity in its day with its version', async () => {
    request.mockResolvedValue([{ id: 8, notes: 'a', version: 1 }, { id: 9, notes: 'theirs', version: 5 }]);
    await expect(fetchActivityRow(act)).resolves.toMatchObject({ version: 5, fields: { notes: 'theirs' } });
  });

  it('gone: not in the day, or the day answers 404 or 403', async () => {
    request.mockResolvedValueOnce([{ id: 8 }]);
    await expect(fetchActivityRow(act)).resolves.toBe('gone');
    request.mockRejectedValueOnce(new ApiError(404, 'x'));
    await expect(fetchActivityRow(act)).resolves.toBe('gone');
    request.mockRejectedValueOnce(new ApiError(403, 'x'));
    await expect(fetchActivityRow(act)).resolves.toBe('gone');
  });

  it('cannot be asked: null (the engine retries instead of calling it a conflict)', async () => {
    request.mockRejectedValueOnce(new Error('offline'));
    await expect(fetchActivityRow(act)).resolves.toBeNull();
  });
});
