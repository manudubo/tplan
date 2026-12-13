// Round 3 item 2, the logic of the "Ask AI" sheet: each proposed change in words (with the trip's own names), the checks
// made before anything is sent, and one sentence for every answer of the agent's API. English and Spanish.
import { afterEach, describe, expect, it } from 'vitest';
import { setLocale } from '@/i18n';
import { ApiError, type AgentProposedOp } from '@/api/client';
import { normalizeTrip } from '@/pages/trip-edit/model';
import { acceptFailure, checkAsk, describeOp, noProposalText, proposalTitle, runFailure } from '@/pages/trip-edit/agent/describe';
import type { ApiTrip } from '@/types';

const TRIP = normalizeTrip({
  id: '7', user_id: '1', name: 'Kansai', description: null, start_date: '2027-03-01', end_date: '2027-03-02',
  cover_image_url: null, countries: [], is_public: false, public_slug: null, transits: [],
  destinations: [{
    id: '11', trip_id: '7', city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-01', end_date: '2027-03-02', lat: 35, lng: 135,
    zoom_level: 12, order_index: 0, hotel: null,
    days: [
      { id: '21', date: '2027-03-01', label: null, color_hex: null, order_index: 0, activities: [
        { id: '31', name: 'Fushimi Inari', lat: 35, lng: 135, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null, version: 2 },
      ] },
      { id: '22', date: '2027-03-02', label: null, color_hex: null, order_index: 1, activities: [] },
    ],
  }],
} as unknown as ApiTrip);

afterEach(() => setLocale('en'));

describe('describeOp', () => {
  it('names the place and the days as the editor does', () => {
    const move: AgentProposedOp = { op: 'move_place', placeId: 31, ifMatch: 2, targetDayId: 22 };
    expect(describeOp(move, TRIP)).toEqual({ text: 'Move “Fushimi Inari” from Mon 1 Mar in Kyoto to Tue 2 Mar in Kyoto', details: [], known: true });
    const add: AgentProposedOp = { op: 'add_place', dayId: 22, name: 'Nishiki Market', time: '12:00', notes: 'Lunch', index: 0 };
    expect(describeOp(add, TRIP)).toEqual({ text: 'Add “Nishiki Market” to Tue 2 Mar in Kyoto at 12:00', details: ['Note: Lunch'], known: true });
    const remove: AgentProposedOp = { op: 'remove_place', placeId: 31, ifMatch: 2 };
    expect(describeOp(remove, TRIP).text).toBe('Remove “Fushimi Inari” from Mon 1 Mar in Kyoto');
  });

  it('an update lists each field it changes', () => {
    const op: AgentProposedOp = { op: 'update_place', placeId: 31, ifMatch: 2, patch: { name: 'Inari', time: null, notes: 'Go early', isOptional: true } };
    expect(describeOp(op, TRIP)).toEqual({
      text: 'Change “Fushimi Inari”',
      details: ['Name: Inari', 'No time', 'Note: Go early', 'Marked as optional'],
      known: true,
    });
  });

  it('a place or day the trip no longer has is said so, and marked unknown', () => {
    const gone: AgentProposedOp = { op: 'move_place', placeId: 99, ifMatch: 1, targetDayId: 98 };
    expect(describeOp(gone, TRIP)).toEqual({ text: 'Move “a place no longer in the trip” from a day no longer in the trip to a day no longer in the trip', details: [], known: false });
  });

  it('Spanish', () => {
    setLocale('es');
    const add: AgentProposedOp = { op: 'add_place', dayId: 21, name: 'Mercado', time: null, notes: null };
    expect(describeOp(add, TRIP).text).toBe('Sumar «Mercado» a lun, 1 mar en Kyoto');
    expect(proposalTitle(1)).toBe('Propuesta: 1 cambio');
    expect(proposalTitle(3)).toBe('Propuesta: 3 cambios');
  });

  it('text from the model stays as it came (the sheet renders it as text)', () => {
    const add: AgentProposedOp = { op: 'add_place', dayId: 21, name: '<img src=x onerror=alert(1)>', time: null, notes: null };
    expect(describeOp(add, TRIP).text).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('checkAsk (before anything leaves the device)', () => {
  it('needs a key shaped like a header value and a request within the limit', () => {
    expect(checkAsk({ key: '', request: 'x' })).toEqual({ key: 'Paste your API key for the provider.' });
    expect(checkAsk({ key: 'has a space', request: 'x' }).key).toMatch(/does not look like an API key/);
    expect(checkAsk({ key: 'short', request: 'x' }).key).toBeDefined();
    expect(checkAsk({ key: 'AIzaFAKE-0123456789', request: '  ' })).toEqual({ request: 'Write what should change.' });
    expect(checkAsk({ key: 'AIzaFAKE-0123456789', request: 'x'.repeat(11) }, 10)).toEqual({ request: 'Up to 10 characters.' });
    expect(checkAsk({ key: ' AIzaFAKE-0123456789 ', request: 'Mové el templo' })).toEqual({});
  });
});

describe('runFailure', () => {
  it.each([
    [new ApiError(502, 'ai_provider_error', 'x', [], null, null, null, 'auth'), 'The provider did not accept the key. Check that it is a Gemini key.', false],
    [new ApiError(502, 'ai_provider_error', 'x', [], null, null, null, 'rate_limit'), 'Your key reached its limit at the provider. Try again later.', false],
    [new ApiError(502, 'ai_provider_error'), 'The provider failed or refused the request. Try again or pick another provider.', false],
    [new ApiError(504, 'ai_provider_timeout'), 'The provider did not answer in time. Try a shorter request.', false],
    [new ApiError(429, 'agent_daily_limit'), 'You reached today\'s limit of AI requests. Try again tomorrow.', false],
    [new ApiError(429, 'rate_limited'), 'Too many requests. Wait a few minutes and try again.', false],
    [new ApiError(404, 'not_found'), 'Asking the AI is not available right now.', true],
    [new TypeError('Failed to fetch'), 'No connection. Your request is still here: try again when you are back online.', false],
  ])('%s', (err, text, off) => {
    expect(runFailure(err, 'Gemini')).toEqual({ text, off });
  });

  it('a run with no proposal says why', () => {
    expect(noProposalText('done')).toBe('The AI proposed no changes.');
    expect(noProposalText('step_cap')).toBe('The AI could not finish a proposal. Try a narrower request.');
  });
});

describe('acceptFailure', () => {
  it.each([
    [new ApiError(409, 'stale_trip'), 'closed', true],
    [new ApiError(412, 'stale_trip'), 'closed', true],
    [new ApiError(409, 'proposal_expired'), 'closed', false],
    [new ApiError(409, 'proposal_not_pending'), 'closed', true],
    [new ApiError(403, 'insufficient_role'), 'closed', true],
    [new ApiError(422, 'trip_quota_exceeded'), 'pending', false],
    [new ApiError(503, 'agent_accept_unavailable'), 'pending', false],
    [new ApiError(500, 'internal_error'), 'pending', false],
  ])('%s', (err, state, reload) => {
    const out = acceptFailure(err);
    expect(out.state).toBe(state);
    expect(out.reload).toBe(reload);
    expect(out.text.length).toBeGreaterThan(0);
  });
});
