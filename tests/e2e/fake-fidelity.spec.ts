import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockTrip, mockUserApiResponse } from './fixtures/mockTrip';
import { mockSessionIdp } from './fixtures/mockSessionIdp';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { apiContract, apiStatus, idpContract, publicTripShape, shapeDiffs } from './fixtures/contracts';
import { claimsOf } from './fixtures/realStack';
import type { Skeleton } from './fixtures/contracts';
import { withoutVersions, activityRow, bankPlaceRow, asListRow, dayRow, destinationRow, hotelRow, meRow, transitRow, tripDetail, tripRow } from './fixtures/apiRows';
import {
  activeTrip, allUnlocatedTrip, japanTrip, longNamesTrip, noActivitiesTrip, pastTrip, singleCityTrip,
  undatedTrip, upcomingTrip, xssTrip,
} from './fixtures/mockTripView';
import { emptyTrip } from './fixtures/mockTripStore';
import { mobileTrip } from './fixtures/mobileScreens';
import { mockAccountCredentials, mockAuthFlows } from './fixtures/mockAuthFlows';
import { forecastBody, mockOpenMeteo } from './fixtures/mockOpenMeteo';
import { flowAnswer } from './fixtures/contracts';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

/**
 * FAKE FIDELITY: no Keycloak, no backend. Proves that the Playwright fakes answer what
 * contracts/{api,idp}-fidelity.json say, the same file contract-api.spec.ts and contract-idp.spec.ts
 * assert against the REAL services (keycloak-flow.yml). Real == contract == fake, so a fake that
 * drifts, or a backend/Keycloak change that is not followed by the fake, fails CI. Audit table:
 * docs/design/TEST-FIDELITY.md.
 */

const C = apiContract;
/** Served by `vite preview` in CI, stubbed here: localhost origins only (a public origin may not frame or call localhost: LNA). */
const BASE = 'http://localhost:5173/tplan';
const HOST = `${BASE}/host.html`;
const CALLBACK = `${BASE}/dashboard.html`;

/** A blank origin to fetch from, so the API/IdP fakes are exercised with real browser fetch semantics. */
async function host(page: Page): Promise<void> {
  await page.route(HOST, (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>host</title>' }));
  // The redirect target of the IdP is never served: only the redirect itself is observed.
  await page.route(/localhost:5173\/tplan\/dashboard\.html/, (r) => r.abort());
  await page.goto(HOST);
}

interface Answer { status: number; headers: Record<string, string>; body: unknown }

async function call(page: Page, method: string, path: string, data?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  return page.evaluate(async ({ method, url, data, headers }) => {
    const res = await fetch(url, {
      method,
      headers: { ...(data === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const text = await res.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body };
  }, { method, url: `${BASE}/api${path}`, data, headers });
}

const dataOf = (a: Answer): unknown => (a.body as { data: unknown }).data;

function expectShape(a: Answer, status: number, shape: Skeleton): void {
  expect(a.status, JSON.stringify(a.body)).toBe(status);
  expect(shapeDiffs(dataOf(a), shape), JSON.stringify(a.body).slice(0, 300)).toEqual([]);
}

function expectErrorAnswer(a: Answer, name: keyof typeof C.errors, extra: Record<string, unknown> = {}): void {
  const c = C.errors[name];
  expect(a.status).toBe(c.status);
  expect(a.body).toMatchObject({ ...c.body, ...extra });
  const keys = [...Object.keys(c.body), ...(c.extraBodyKeys ?? []), ...(name === 'validation' ? ['issues'] : [])];
  expect(Object.keys(a.body as object).sort()).toEqual(keys.sort());
  if (c.headers && !Array.isArray(c.headers)) for (const [h, v] of Object.entries(c.headers)) expect(a.headers[h]).toBe(v);
  if (Array.isArray(c.headers)) for (const h of c.headers) expect(a.headers[h]).toBeTruthy();
}

test.describe('API fakes follow contracts/api-fidelity.json', () => {
  test('mockApi: DELETE /users/me and the export answer the account contract (403 reauth, 422, 200, 202, 503, 429)', async ({ page }) => {
    await host(page);
    const account: { fresh?: boolean; outcome?: 'deleted' | 'deleting' | 'unavailable' | 'rate'; deleted?: boolean } = { fresh: false };
    await mockApi(page, { account });
    expectErrorAnswer(await call(page, 'DELETE', '/users/me', { confirm: 'test@example.com' }), 'reauthRequired');
    expect(account.deleted).toBeUndefined();
    account.fresh = true;
    expectErrorAnswer(await call(page, 'DELETE', '/users/me', { confirm: 'nobody@example.com' }), 'confirmationMismatch');
    expectErrorAnswer(await call(page, 'DELETE', '/users/me', {}), 'confirmationMismatch');
    const ok = await call(page, 'DELETE', '/users/me', { confirm: ' TEST@example.com ' });
    expect(ok.status).toBe(C.statuses['accountDelete']);
    expect(ok.body).toEqual({ success: true, data: { state: 'deleted' } });
    account.outcome = 'deleting';
    const pending = await call(page, 'DELETE', '/users/me', { confirm: 'test@example.com' });
    expect(pending.status).toBe(C.statuses['accountDeletePending']);
    expect(pending.body).toEqual({ success: true, data: { state: 'deleting' } });
    account.outcome = 'unavailable';
    expect((await call(page, 'DELETE', '/users/me', { confirm: 'test@example.com' })).status).toBe(503);
    account.outcome = 'rate';
    expectErrorAnswer(await call(page, 'DELETE', '/users/me', { confirm: 'x' }), 'rateLimited', { retryAfter: 3600 });

    const file = await call(page, 'GET', '/users/me/export');
    expect(file.status).toBe(C.statuses['accountExport']);
    expect(file.headers['content-disposition']).toMatch(/^attachment; filename="travelmap-export-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(file.headers['cache-control']).toBe('no-store');
    expect(Object.keys(file.body as object).sort()).toEqual(['account', 'exported_at', 'format', 'trips', 'version']);
    expect(JSON.stringify(file.body)).not.toMatch(/public_slug|keycloak_id|"id"/);
  });


  test('mockApi: DELETE /users/me/passkeys/:id answers the passkey contract (403 reauth, 404, 409 last, 200, 409 busy, 503, 429)', async ({ page }) => {
    await host(page);
    const passkeys: { ids: string[]; hasPassword?: boolean; outcome?: 'busy' | 'unavailable' | 'rate'; reauthFirst?: number } = { ids: ['a', 'b'], reauthFirst: 1 };
    await mockApi(page, { passkeys });
    expectErrorAnswer(await call(page, 'DELETE', '/users/me/passkeys/a'), 'reauthRequired');
    expect(passkeys.ids).toEqual(['a', 'b']);
    expectErrorAnswer(await call(page, 'DELETE', '/users/me/passkeys/zzz'), 'passkeyNotFound');
    const ok = await call(page, 'DELETE', '/users/me/passkeys/a');
    expect(ok.status).toBe(C.statuses['passkeyDelete']);
    expect(ok.body).toEqual({ success: true, data: { remaining: 1 } });
    expectErrorAnswer(await call(page, 'DELETE', '/users/me/passkeys/b'), 'lastPasskey');
    passkeys.hasPassword = true;
    expect(((await call(page, 'DELETE', '/users/me/passkeys/b')).body as { data: { remaining: number } }).data.remaining).toBe(0);
    passkeys.ids = ['c'];
    passkeys.outcome = 'busy';
    expectErrorAnswer(await call(page, 'DELETE', '/users/me/passkeys/c'), 'passkeyBusy');
    passkeys.outcome = 'unavailable';
    expectErrorAnswer(await call(page, 'DELETE', '/users/me/passkeys/c'), 'tryAgainLater');
    passkeys.outcome = 'rate';
    expectErrorAnswer(await call(page, 'DELETE', '/users/me/passkeys/c'), 'rateLimited', { retryAfter: 3600 });
  });

  test('every exported fake trip conforms to the real trip-detail shape (numeric-string coordinates, all columns)', () => {
    // noCoordsTrip is left out on purpose: it carries blank-string coordinates ('' / '  ') to prove the
    // app tolerates what a numeric column can never hold. Everything else must be a possible backend answer.
    const fixtures: Record<string, unknown> = {
      mockTrip, japanTrip: japanTrip(), singleCityTrip, noActivitiesTrip, allUnlocatedTrip, longNamesTrip, xssTrip,
      upcomingTrip: upcomingTrip(), activeTrip, pastTrip, undatedTrip, emptyTrip: emptyTrip(), mobileTrip: mobileTrip(),
    };
    for (const [name, trip] of Object.entries(fixtures)) {
      expect(shapeDiffs(trip, C.shapes.tripDetail), name).toEqual([]);
    }
    expect(shapeDiffs(mockUserApiResponse.data, C.shapes.me)).toEqual([]);
  });

  test('row builders conform to their shapes', () => {
    expect(shapeDiffs(tripRow(), C.shapes.trip)).toEqual([]);
    expect(shapeDiffs(destinationRow({ lat: 35.5, lng: 139 }), C.shapes.destination)).toEqual([]);
    expect(shapeDiffs(hotelRow(), C.shapes.hotel)).toEqual([]);
    expect(shapeDiffs(dayRow(), C.shapes.day)).toEqual([]);
    expect(shapeDiffs(activityRow({ lat: 1.5, lng: 2.5 }), C.shapes.activity)).toEqual([]);
    expect(shapeDiffs(meRow(), C.shapes.me)).toEqual([]);
    expect(shapeDiffs(tripDetail({ id: 3 }), C.shapes.tripDetail)).toEqual([]);
    // The place bank (0039): GET /trips/:id carries the ideas; the public payload never does.
    const withIdeas = tripDetail({ id: 3, bank: [bankPlaceRow({ id: 9, trip_id: 3, name: 'Nanzen-ji', lat: 35.011, lng: 135.794 })] });
    expect(shapeDiffs(withIdeas, C.shapes.tripDetail)).toEqual([]);
    expect(shapeDiffs(withoutVersions(withIdeas), publicTripShape)).toContain('$.bank: not in the contract');
    // A leg, unpriced and priced (0030): the owner's payload carries both columns; the public one neither them nor the reference.
    for (const leg of [transitRow(), transitRow({ price_minor: 1450000, price_currency: 'JPY' })]) {
      expect(shapeDiffs(tripDetail({ id: 3, transits: [leg] }), C.shapes.tripDetail)).toEqual([]);
      // The order of the differences is not part of the check: compare them sorted.
      expect(shapeDiffs(withoutVersions(tripDetail({ id: 3, transits: [leg] })), publicTripShape).sort()).toEqual(['$.role: not in the contract', '$.permissions: not in the contract', '$.user_id: not in the contract', '$.transits[0].reference_code: not in the contract', '$.transits[0].price_minor: not in the contract', '$.transits[0].price_currency: not in the contract'].sort());
    }
    // GET /trips/:id carries the legs and the caller's role/permissions; the public payload and the list rows do not.
    expect(tripDetail({ id: 3 })).toMatchObject({ transits: [], role: 'owner' });
    expect(shapeDiffs(withoutVersions(tripDetail({ id: 3 })), publicTripShape)).toEqual(['$.role: not in the contract', '$.permissions: not in the contract', '$.user_id: not in the contract']);
    expect(Object.keys(asListRow(tripDetail({ id: 3 })))).not.toEqual(expect.arrayContaining(['transits', 'role', 'permissions']));
    // The checker itself: a numeric coordinate (what the fakes used to send) and a missing column are caught.
    expect(shapeDiffs({ ...activityRow(), lat: 35.7 }, C.shapes.activity)).not.toEqual([]);
    const { notes: _gone, ...missing } = activityRow();
    expect(shapeDiffs(missing, C.shapes.activity)).not.toEqual([]);
  });

  test('mockApi: errors (401 missing/invalid, 403, 422, 404, 429, 500) are the backend envelopes', async ({ page }) => {
    await host(page);
    const unauthorized = { first: 2, rejected: 0 };
    const verification = { verified: false };
    await mockApi(page, { unauthorized, verification });
    expectErrorAnswer(await call(page, 'GET', '/trips'), 'unauthorizedMissing');
    expectErrorAnswer(await call(page, 'GET', '/trips', undefined, { authorization: 'Bearer x.y.z' }), 'unauthorizedInvalid');
    expectErrorAnswer(await call(page, 'GET', '/trips'), 'emailNotVerified');
    expectErrorAnswer(await call(page, 'POST', '/trips', { name: 'x' }), 'emailNotVerified');
    // The sign-up flow reads /users/me while unverified (and public sharing needs no token).
    expectShape(await call(page, 'GET', '/users/me'), apiStatus('meFirstCall'), C.shapes.me);
    expect(((await call(page, 'GET', '/users/me')).body as { data: { email_verified: boolean } }).data.email_verified).toBe(false);
    verification.verified = true;
    expect((await call(page, 'GET', '/trips')).status).toBe(200);
  });

  test('mockApi: 422 carries code + issues; 404 and 400 ids; 429 with Retry-After; 500', async ({ page }) => {
    await host(page);
    const unknownTrip = await mockApi(page, { tripStatus: 404 });
    expect(unknownTrip).toEqual([]);
    const blank = await call(page, 'POST', '/trips', { name: '  ' });
    expectErrorAnswer(blank, 'validation');
    for (const issue of (blank.body as { issues: object[] }).issues) expect(Object.keys(issue).sort()).toEqual([...C.errors.validation.issueKeys!].sort());
    expect(((blank.body as { issues: Array<{ path: string }> }).issues)[0]!.path).toBe('name');
    expectErrorAnswer(await call(page, 'GET', '/trips/1'), 'tripNotFound');
    expectErrorAnswer(await call(page, 'GET', '/public/trips/00000000-0000-0000-0000-000000000000'), 'tripNotFound');
    expectErrorAnswer(await call(page, 'GET', '/public/trips/abc'), 'invalidSlug');

    for (const [failWith, name] of [[429, 'rateLimited'], [500, 'internal']] as const) {
      const p = await page.context().newPage();
      await host(p);
      await mockApi(p, { failWith });
      expectErrorAnswer(await call(p, 'GET', '/trips'), name, name === 'rateLimited' ? { retryAfter: 30 } : {});
      await p.close();
    }
    const w = await page.context().newPage();
    await host(w);
    await mockApi(w, { failWrites: true });
    expectErrorAnswer(await call(w, 'POST', '/trips', { name: 'x' }), 'internal');
    expect((await call(w, 'GET', '/trips')).status).toBe(200);
    await w.close();
  });

  test('mockApi: trips CRUD answers with the real statuses, envelopes and row shapes', async ({ page }) => {
    await host(page);
    await mockApi(page);
    expect((await call(page, 'GET', '/users/me')).status).toBe(apiStatus('meFirstCall'));
    expectShape(await call(page, 'GET', '/users/me'), C.statuses['me']!, C.shapes.me);

    // List rows carry no children, detail carries the whole tree, even though the fake stores one tree.
    expectShape(await call(page, 'GET', '/trips'), C.statuses['list']!, [C.shapes.tripListItem]);
    const first = ((await call(page, 'GET', '/trips')).body as { data: Array<Record<string, unknown>> }).data[0]!;
    expect(first).not.toHaveProperty('destinations');
    expect(first).toMatchObject({ destination_count: 1, day_count: 1, activity_count: 1 });
    expectShape(await call(page, 'GET', '/trips/1'), C.statuses['detail']!, C.shapes.tripDetail);
    expectShape(await call(page, 'GET', `/public/trips/${tripRow()['public_slug'] as string}`), 200, publicTripShape);

    const created = await call(page, 'POST', '/trips', { name: 'New', start_date: '2026-02-01', end_date: '2026-02-02' });
    expectShape(created, C.statuses['createTrip']!, C.shapes.trip);
    expect((dataOf(created) as { name: string }).name).toBe('New');
    expectShape(await call(page, 'PATCH', '/trips/1', { name: 'Renamed' }), C.statuses['patch']!, C.shapes.trip);

    const dest = await call(page, 'POST', '/trips/1/destinations', { city_name: 'Kyoto', country: 'Japan', lat: 35.0116, lng: 135.7681, order_index: 1 });
    expectShape(dest, C.statuses['createDestination']!, C.shapes.destination);
    expect((dataOf(dest) as { lat: unknown }).lat).toBe('35.0116');
    expectShape(await call(page, 'PATCH', '/trips/1/destinations/1', { zoom_level: 9 }), C.statuses['patch']!, C.shapes.destination);
    expect((dataOf(await call(page, 'PATCH', '/trips/1/destinations/1', { zoom_level: 9 })) as { city_name: string }).city_name).toBe('Tokyo'); // merged into the stored row
    expectShape(await call(page, 'PUT', '/trips/1/destinations/1/hotel', { name: 'H', lat: 1.5, lng: 2.5 }), C.statuses['upsertHotel']!, C.shapes.hotel);
    expectShape(await call(page, 'GET', '/trips/1/destinations/1/hotel'), 200, C.shapes.hotel);
    expectErrorAnswer(await call(page, 'GET', '/trips/1/destinations/99/hotel'), 'hotelNotFound');
    expectShape(await call(page, 'POST', '/trips/1/destinations/1/days', { date: '2026-01-02', label: 'Day 2' }), C.statuses['createDay']!, C.shapes.day);
    expectShape(await call(page, 'PATCH', '/trips/1/destinations/1/days/1', { label: 'Renamed' }), C.statuses['patch']!, C.shapes.day);
    expectShape(await call(page, 'POST', '/trips/1/destinations/1/days/1/activities', { name: 'Walk' }), C.statuses['createActivity']!, C.shapes.activity);
    expectShape(await call(page, 'PATCH', '/trips/1/destinations/1/days/1/activities/1', { notes: 'x' }), C.statuses['patch']!, C.shapes.activity);
    const reordered = await call(page, 'POST', '/trips/1/destinations/1/days/1/activities/reorder', { ordered_ids: [7, 1] });
    expectShape(reordered, C.statuses['reorderActivities']!, [C.shapes.activity]);
    expect((dataOf(reordered) as Array<{ id: number }>).map((a) => a.id)).toEqual([7, 1]);

    for (const [path, what] of [
      ['/trips/1/destinations/1/days/1/activities/1', 'activity'], ['/trips/1/destinations/1/days/1', 'day'],
      ['/trips/1/destinations/1/hotel', 'hotel'], ['/trips/1/destinations/1', 'destination'], ['/trips/1', 'trip'],
    ] as const) {
      const res = await call(page, 'DELETE', path);
      expect(res.status, path).toBe(C.statuses['delete']);
      expect(res.body).toEqual({ success: true, message: C.deleteMessages[what] });
    }
  });

  test('asListRow drops the children and keeps every column of the trip row', () => {
    expect(shapeDiffs(asListRow(mockTrip), C.shapes.trip)).toEqual([]);
  });
});

test.describe('IdP fakes follow contracts/idp-fidelity.json', () => {
  const C2 = idpContract;
  const KC = 'http://localhost:8080';
  const OIDC = `${KC}/realms/japan-trip/protocol/openid-connect`;
  const REDIRECT = CALLBACK;

  const authorize = (extra: Record<string, string> = {}, pkce = true): string => {
    const p = new URLSearchParams({
      client_id: C2.client, redirect_uri: REDIRECT, response_type: 'code', scope: 'openid', state: 'abc', nonce: 'n1', response_mode: 'fragment', ...extra,
    });
    if (pkce) { p.set('code_challenge', 'x'); p.set('code_challenge_method', 'S256'); }
    return `${OIDC}/auth?${p.toString()}`;
  };

  /**
   * Load an authorize request the way keycloak-js's silent check-sso does (in an iframe) and return
   * the fragment of the redirect the IdP answered with, or null when it answered with a page (login).
   */
  async function landing(page: Page, url: string): Promise<URLSearchParams | null> {
    await page.goto(HOST);
    const [answer] = await Promise.all([
      page.waitForResponse((r) => r.url().startsWith(`${OIDC}/auth`)),
      page.evaluate((src) => {
        const f = document.createElement('iframe');
        f.src = src;
        document.body.append(f);
      }, url),
    ]);
    const location = answer.headers()['location'];
    return location ? new URLSearchParams(new URL(location).hash.slice(1)) : null;
  }

  const token = (page: Page, form: Record<string, string>): Promise<Answer> =>
    page.evaluate(async ({ url, form }) => {
      const res = await fetch(url, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
      const text = await res.text();
      return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: JSON.parse(text) as unknown };
    }, { url: `${OIDC}/token`, form });

  test('mockSessionIdp: authorize fragments, PKCE, token set and claims, the dead-session 400', async ({ page }) => {
    await host(page);
    const idp = await mockSessionIdp(page.context(), { alive: true });

    const code = await landing(page, authorize({ prompt: 'none' }));
    expect([...code!.keys()].sort()).toEqual([...C2.authorize.codeFragmentKeys].sort());
    expect(code!.get('state')).toBe('abc');
    expect([...(await landing(page, authorize({}, false)))!.keys()]).toContain('error'); // no S256 challenge: refused
    expect((await landing(page, authorize({}, false)))!.get('error')).toBe(C2.authorize.missingPkceError);

    const issued = await token(page, { grant_type: 'authorization_code', client_id: C2.client, code: code!.get('code')! });
    expect(issued.status).toBe(200);
    // (The credentialed cross-origin fetch above succeeding already proves ACAO = origin and ACAC = true.)
    const set = issued.body as Record<string, unknown>;
    for (const key of C2.tokenResponse.requiredKeys) expect(set).toHaveProperty(key);
    expect(set['token_type']).toBe(C2.tokenResponse.tokenType);
    for (const claim of C2.accessTokenClaims) expect(claimsOf(set['access_token'] as string), claim).toHaveProperty(claim);
    for (const claim of C2.idTokenClaims) expect(claimsOf(set['id_token'] as string), claim).toHaveProperty(claim);
    expect(claimsOf(set['id_token'] as string)['nonce']).toBe('n1');
    expect(claimsOf(set['access_token'] as string)['iss']).toBe(`${KC}/realms/japan-trip`);

    expect((await token(page, { grant_type: 'refresh_token', client_id: C2.client, refresh_token: set['refresh_token'] as string })).status).toBe(200);
    idp.alive = false;
    const dead = await token(page, { grant_type: 'refresh_token', client_id: C2.client, refresh_token: set['refresh_token'] as string });
    expect(dead.status).toBe(C2.refresh.sessionEnded.status);
    expect(dead.body).toEqual(C2.refresh.sessionEnded.body);

    const none = await landing(page, authorize({ prompt: 'none' }));
    expect([...none!.keys()].sort()).toEqual([...C2.authorize.loginRequiredFragmentKeys].sort());
    expect(none!.get('error')).toBe(C2.authorize.loginRequiredError);
    expect(await landing(page, authorize())).toBeNull(); // a plain request shows the login page
  });

  test('mockSessionIdp: logout follows Keycloak (hint ends the session, no hint asks, unregistered URI refused)', async ({ page }) => {
    await host(page);
    const back = 'http://localhost:5173/tplan/index.html';
    const idp = await mockSessionIdp(page.context(), { alive: true });
    const logout = (params: Record<string, string>): string => `${OIDC}/logout?${new URLSearchParams(params).toString()}`;
    /** The IdP's answer to a top-level logout navigation (the redirect target itself is never served). */
    const answerTo = async (params: Record<string, string>): Promise<{ status: number; location: string | undefined }> => {
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().startsWith(`${OIDC}/logout`)),
        page.goto(logout(params)).catch(() => undefined),
      ]);
      return { status: res.status(), location: res.headers()['location'] };
    };

    // Live session, no id_token_hint: the confirmation page, nothing ended.
    expect(await answerTo({ client_id: C2.client, post_logout_redirect_uri: back })).toEqual({ status: C2.logout.hintlessLiveSessionStatus, location: undefined });
    expect(idp.alive).toBe(true);
    expect(await answerTo({ client_id: C2.client, post_logout_redirect_uri: 'http://evil.example/' })).toEqual({ status: C2.logout.unregisteredRedirectStatus, location: undefined });
    expect(idp.alive).toBe(true);
    expect(await answerTo({ id_token_hint: 'h', client_id: C2.client, post_logout_redirect_uri: back, state: 'bye' })).toEqual({ status: C2.logout.redirectStatus, location: `${back}?state=bye` });
    expect(idp.alive).toBe(false);
    // No session left: a plain redirect.
    expect(await answerTo({ client_id: C2.client, post_logout_redirect_uri: back })).toEqual({ status: C2.logout.redirectStatus, location: back });
    // No parameters: the confirmation page.
    const fresh = await page.context().newPage();
    await fresh.goto(`${OIDC}/logout`);
    await expect(fresh.locator('h1')).toContainText('log out');
  });

  test('mockKeycloakLoggedIn / LoggedOut: same fragments and token claims as the real Keycloak', async ({ page }) => {
    await host(page);
    await mockKeycloakLoggedOut(page);
    const out = await landing(page, authorize({ prompt: 'none' }));
    expect([...out!.keys()].sort()).toEqual([...C2.authorize.loginRequiredFragmentKeys].sort());
    await page.unroute('**/realms/**');
    await mockKeycloakLoggedIn(page);
    const inn = await landing(page, authorize({ prompt: 'none' }));
    expect([...inn!.keys()].sort()).toEqual([...C2.authorize.codeFragmentKeys].sort());
    const set = (await token(page, { grant_type: 'authorization_code', client_id: C2.client, code: inn!.get('code')! })).body as Record<string, unknown>;
    for (const key of C2.tokenResponse.requiredKeys) expect(set).toHaveProperty(key);
    for (const claim of C2.accessTokenClaims) expect(claimsOf(set['access_token'] as string), claim).toHaveProperty(claim);
    for (const claim of C2.idTokenClaims) expect(claimsOf(set['id_token'] as string), claim).toHaveProperty(claim);
  });
});

test.describe('Other fakes follow their contracts', () => {
  test('mockAuthFlows answers the cases of contracts/auth-flows.json (the ones the real backend is proven to give)', async ({ page }) => {
    await host(page);
    await mockAuthFlows(page);
    const same = async (method: string, path: string, data: unknown, id: string, retryAfter?: number): Promise<void> => {
      const want = flowAnswer(id, retryAfter);
      const got = await call(page, method, path, data);
      expect(got.status, id).toBe(want.status);
      expect(got.body, id).toMatchObject(want.body);
    };
    await same('POST', '/auth/email-verify/request', {}, 'verify.request.sent');
    await same('POST', '/auth/email-verify/confirm', { code: '123456' }, 'verify.confirm.ok');
    await same('POST', '/auth/email-verify/confirm', { code: '000000' }, 'verify.confirm.wrong');
    expect(((await call(page, 'POST', '/auth/email-verify/confirm', { code: '000000' })).body as Record<string, unknown>)['attemptsLeft']).toBeUndefined(); // the backend never reports it
    await same('POST', '/auth/recovery/request', { email: 'a@example.test' }, 'recovery.request.generic');
    await same('POST', '/auth/recovery/confirm', { email: 'a@example.test', code: '000000', new_password: 'a-long-enough-password' }, 'recovery.confirm.invalid');
    await same('POST', '/auth/recovery/confirm', { email: 'a@example.test', code: '123456', new_password: 'short' }, 'recovery.confirm.weak_password');
    expect((await call(page, 'POST', '/auth/recovery/confirm', { email: 'a@example.test', code: '123456', new_password: 'a-long-enough-password' })).status).toBe(200);
    await same('POST', '/auth/password-change/request', {}, 'pwchange.request.sent');
    await same('POST', '/auth/password-change/confirm', { code: '123456', new_password: 'a-long-enough-password' }, 'pwchange.confirm.ok');
    await same('POST', '/auth/password-change/confirm', { code: '000000', new_password: 'a-long-enough-password' }, 'pwchange.confirm.wrong');
    await same('POST', '/auth/password-change/confirm', { code: '123456', new_password: 'short' }, 'pwchange.confirm.weak_password');
  });

  test('mockAccountCredentials lists credentials like the Keycloak account API', async ({ page }) => {
    await host(page);
    await mockAccountCredentials(page, { passkeys: 0, passwords: 1 });
    for (const type of idpContract.accountCredentials.types) {
      const entries = await page.evaluate(async (u) => (await fetch(u)).json() as Promise<Array<Record<string, unknown>>>, `http://localhost:28080/realms/japan-trip/account/credentials?type=${type}`);
      expect(entries).toHaveLength(1);
      for (const key of idpContract.accountCredentials.entryKeys) expect(entries[0]).toHaveProperty(key);
      const metas = entries[0]!['userCredentialMetadatas'] as Array<{ credential: Record<string, unknown> }>;
      expect(metas).toHaveLength(type === 'password' ? 1 : 0);
      for (const m of metas) for (const key of idpContract.accountCredentials.credentialKeys) expect(m.credential).toHaveProperty(key);
    }
  });

  test('mockOpenMeteo bodies have the keys of contracts/openmeteo-fidelity.json', async ({ page }) => {
    const meteo = JSON.parse(readFileSync(path.resolve(__dirname, '../../contracts/openmeteo-fidelity.json'), 'utf8')) as {
      requiredTopLevelKeys: string[]; currentKeys: string[]; dailyKeys: string[]; error: { status: number; keys: string[] };
    };
    const body = forecastBody(new URL('https://api.open-meteo.com/v1/forecast?latitude=35.68&longitude=139.65&forecast_days=3')) as Record<string, Record<string, unknown>>;
    for (const key of meteo.requiredTopLevelKeys) expect(body).toHaveProperty(key);
    expect(Object.keys(body['current']!).sort()).toEqual([...meteo.currentKeys].sort());
    expect(Object.keys(body['daily']!).sort()).toEqual([...meteo.dailyKeys].sort());
    // The failure answers of the fake carry the real error body keys.
    await host(page);
    const m = await mockOpenMeteo(page, 'http500');
    const failure = await page.evaluate(async () => {
      const r = await fetch('https://api.open-meteo.com/v1/forecast?latitude=1&longitude=2');
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    });
    expect(m.requests).toHaveLength(1);
    for (const key of meteo.error.keys) expect(failure.body).toHaveProperty(key);
  });
});
