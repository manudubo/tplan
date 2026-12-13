// UX-03: the hand-over of a first stop the dashboard could not add (modules/pendingTrip.ts) and the words of the banner
// (modules/firstStopNotice.ts), in English and Spanish.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { setLocale } from '@/i18n/locale';
import { FAILED_STOP_KEY, PENDING_MAX_AGE_MS, stashFailedFirstStop, stopErrorOf, takeFailedFirstStop, type FailedFirstStop } from '@/modules/pendingTrip';
import { firstStopNotice, firstStopReason } from '@/modules/firstStopNotice';

const body = { city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-04', end_date: '2027-03-08', lat: 35.0116, lng: 135.7681, zoom_level: 12, order_index: 0 };
const failed = (over: Partial<FailedFirstStop> = {}): FailedFirstStop => ({
  tripId: '9', body, key: 'key-12345678', error: { status: 429, code: 'rate_limited', retryAfterSec: 30, quota: null, unreached: false }, ...over,
});

beforeEach(() => { window.sessionStorage.clear(); });
afterEach(() => { setLocale('en'); });

describe('the hand-over (sessionStorage, this tab)', () => {
  it('is read once, for its own trip only, and a Retry-After counts the time spent getting here', () => {
    stashFailedFirstStop(failed(), 1_000);
    expect(takeFailedFirstStop('8', 5_000)).toBeNull();
    stashFailedFirstStop(failed(), 1_000);
    expect(takeFailedFirstStop('9', 11_000)).toMatchObject({ tripId: '9', key: 'key-12345678', body, error: { retryAfterSec: 20 } });
    expect(window.sessionStorage.getItem(FAILED_STOP_KEY)).toBeNull();
  });

  it('a stale, damaged or forged one reads as nothing', () => {
    stashFailedFirstStop(failed(), 0);
    expect(takeFailedFirstStop('9', PENDING_MAX_AGE_MS + 1)).toBeNull();
    stashFailedFirstStop(failed({ key: 'bad key with spaces' }), 0);
    expect(takeFailedFirstStop('9', 1)).toBeNull();
    stashFailedFirstStop(failed({ body: { ...body, lat: 500 } }), 0);
    expect(takeFailedFirstStop('9', 1)).toBeNull();
    window.sessionStorage.setItem(FAILED_STOP_KEY, '{not json');
    expect(takeFailedFirstStop('9', 1)).toBeNull();
  });

  it('keeps only what says what went wrong', () => {
    expect(stopErrorOf(new TypeError('Failed to fetch'))).toEqual({ status: null, code: null, retryAfterSec: null, quota: null, unreached: true });
    expect(stopErrorOf(Object.assign(new Error('x'), { status: 422, code: 'trip_quota_exceeded', quota: { resource: 'destinations', maximum: 60 }, issues: [{ path: 'a' }] })))
      .toEqual({ status: 422, code: 'trip_quota_exceeded', retryAfterSec: null, quota: { resource: 'destinations', maximum: 60 }, unreached: false });
  });
});

describe('the reason, by kind of failure', () => {
  const e = (over: Partial<FailedFirstStop['error']>): FailedFirstStop['error'] => ({ status: null, code: null, retryAfterSec: null, quota: null, unreached: false, ...over });

  it.each([
    ['no connection', e({ unreached: true }), "Couldn't reach the server.", true],
    ['the place service', e({ status: 503, code: 'upstream_unavailable' }), "The outside service we ask for this isn't answering right now.", true],
    ['our server', e({ status: 500, code: 'internal_error' }), 'The server had a problem.', true],
    ['a full trip', e({ status: 422, code: 'trip_quota_exceeded', quota: { resource: 'destinations', maximum: 60 } }), 'most stops it can hold (60)', false],
  ])('%s', (_name, error, text, retry) => {
    const r = firstStopReason(error);
    expect(r.text).toContain(text);
    expect(r.retry).toBe(retry);
  });

  it('an expired session offers no retry: the session notice has Sign in', () => {
    expect(firstStopReason(e({ status: 401, code: 'unauthorized' })).retry).toBe(false);
  });

  it('a rate limit holds the button for the server\'s wait', () => {
    expect(firstStopReason(e({ status: 429, retryAfterSec: 12 }))).toMatchObject({ retry: true, waitSec: 12 });
  });

  it('in Spanish', () => {
    setLocale('es');
    const notice = firstStopNotice({ city: 'Kioto', error: e({ status: 503, code: 'upstream_unavailable' }), add: () => new Promise(() => {}), onAdded: () => {} });
    expect(notice.textContent).toContain('Tu viaje está listo, pero Kioto no se agregó.');
    expect(notice.textContent).toContain('También podés agregar la parada en Agregar un destino.');
    expect(notice.querySelector('#first-stop-retry')?.textContent).toBe('Agregar Kioto');
    expect(notice.querySelector('#first-stop-dismiss')?.textContent).toBe('Cerrar');
  });
});
