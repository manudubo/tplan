// SV-03 (wave A, a1fee18): a trip that already holds the most stops, days or places the API allows is answered with a 422
// `trip_quota_exceeded` and the members `resource` and `maximum`, with no field issues. Every place that creates a stop, a
// day or a place says so in its own sentence (es and en), never "check this value" or "the server had a problem".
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

import { setLocale } from '@/i18n/locale';
import { ApiError, tripQuotaOf } from '@/api/client';
import { quotaText, saveErrorText } from '@/modules/serverIssues';
import { saveErrorMessage } from '@/pages/trip-edit/formHelpers';
import { classifyError } from '@/pages/trip-edit/saveQueue';
import { reasonText } from '@/modules/changeQueue/status';
import type { OutboxEntry } from '@/modules/changeQueue/outbox';

const full = (resource: string, maximum: number): ApiError =>
  new ApiError(422, 'trip_quota_exceeded', 'A trip can have at most', [], null, tripQuotaOf({ code: 'trip_quota_exceeded', resource, maximum }));

afterEach(() => { vi.restoreAllMocks(); setLocale('en'); });

describe('the API client keeps the quota of the problem body', () => {
  it('reads resource and maximum from a 422 trip_quota_exceeded', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      type: 'about:blank', title: 'Unprocessable Content', status: 422, code: 'trip_quota_exceeded', error: 'A trip can have at most 60 destinations',
      resource: 'destinations', maximum: 60, issues: [],
    }), { status: 422, headers: { 'Content-Type': 'application/problem+json' } }));
    vi.resetModules();
    const client = await import('@/api/client');
    await expect(client.createDestination('9', { city_name: 'Kyoto' })).rejects.toMatchObject({
      status: 422, code: 'trip_quota_exceeded', quota: { resource: 'destinations', maximum: 60 },
    });
  });

  it('trusts nothing malformed and nothing of another code', () => {
    expect(tripQuotaOf({ code: 'trip_quota_exceeded', resource: 'hotels', maximum: 3 })).toBeNull();
    expect(tripQuotaOf({ code: 'trip_quota_exceeded', resource: 'days', maximum: '500' })).toBeNull();
    expect(tripQuotaOf({ code: 'trip_quota_exceeded', resource: 'days', maximum: 0 })).toBeNull();
    expect(tripQuotaOf({ code: 'validation_error', resource: 'days', maximum: 500 })).toBeNull();
    expect(tripQuotaOf(null)).toBeNull();
  });
});

describe.each([
  ['en', { destinations: 'This trip already has the most stops it can hold (60). Remove one to add another.',
    days: 'This trip already has the most days it can hold (500). Remove one to add another.',
    activities: 'This trip already has the most places it can hold (2000). Remove one to add another.' }],
  ['es', { destinations: 'Este viaje ya tiene la cantidad máxima de paradas (60). Quitá una para sumar otra.',
    days: 'Este viaje ya tiene la cantidad máxima de días (500). Quitá uno para sumar otro.',
    activities: 'Este viaje ya tiene la cantidad máxima de lugares (2000). Quitá uno para sumar otro.' }],
] as const)('the sentence for a full trip (%s)', (lang, text) => {
  it('names what is full and the number', () => {
    setLocale(lang);
    expect(quotaText(full('destinations', 60))).toBe(text.destinations);
    expect(quotaText(full('days', 500))).toBe(text.days);
    expect(quotaText(full('activities', 2000))).toBe(text.activities);
  });
});

describe('every screen that creates a stop, a day or a place uses it', () => {
  it('a body without its members still says the trip is full, never "check this value"', () => {
    expect(quotaText(new ApiError(422, 'trip_quota_exceeded'))).toBe('This trip already holds as much as it can. Remove something to add more.');
    // A mocked client puts the members on the error itself.
    expect(quotaText({ status: 422, code: 'trip_quota_exceeded', resource: 'days', maximum: 500 })).toContain('(500)');
    expect(quotaText(new ApiError(422, 'validation_error'))).toBeNull();
    expect(quotaText(new ApiError(500, 'trip_quota_exceeded'))).toBeNull();
  });

  it('the shared save text (AI planner, budget) and the editor queue', () => {
    const err = full('activities', 2000);
    expect(saveErrorText(err, { invalidPlain: 'Check the form.', other: 'Could not save.' })).toContain('most places it can hold (2000)');
    expect(saveErrorMessage(err)).toContain('most places it can hold (2000)');
    expect(classifyError(err)).toEqual({ kind: 'permanent', message: expect.stringContaining('(2000)') });
  });

  it('the change queue says the trip reached its limit', () => {
    const entry = { error: { status: 422, code: 'trip_quota_exceeded', at: 0 } } as unknown as OutboxEntry;
    expect(reasonText(entry)).toBe('The trip has reached its limit for this kind of change.');
  });
});
