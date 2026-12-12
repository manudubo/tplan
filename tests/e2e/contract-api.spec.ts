import { expect, test } from './fixtures/kc-admin';
import { probe, probeReport } from './fixtures/probe';
import type { APIRequestContext, APIResponse, Browser } from '@playwright/test';
import {
  API_URL, KEYCLOAK_URL, MASTER_PW_FILE, REALM, REQUIRE_BACKEND, REQUIRE_KC, THROWAWAY_PASSWORD,
  setAccessTokenLifespan, signIn, uniqueUser,
} from './fixtures/realStack';
import type { RealSession } from './fixtures/realStack';
import { apiContract, apiStatus, publicTripShape, shapeDiffs } from './fixtures/contracts';
import type { ApiErrorContract } from './fixtures/contracts';

/**
 * CONTRACT: the backend answers that the e2e fakes (mockApi.ts, mockTrip.ts, qa-followup's fakeApi)
 * stand in for, asserted against the REAL backend (Hono + Postgres, REQUIRE_VERIFIED_EMAIL=true)
 * with REAL Keycloak tokens. Expected values come from contracts/api-fidelity.json, the file the
 * fakes are built from and fake-fidelity.spec.ts checks them against. Audit:
 * docs/design/TEST-FIDELITY.md.
 *
 * Needs keycloak-flow.yml's Keycloak and scripts/ci/registration-stack.sh's backend (E2E_API_URL).
 * Locally without them every test is fixme; with CI_KEYCLOAK=1 / CI_BACKEND=1 a missing
 * precondition FAILS. The 429 test burns the per-user trip-creation limit of a throwaway account.
 */

const C = apiContract;

test.describe.configure({ mode: 'serial' });

test.beforeEach(async ({ request }) => {
  const realm = await probe(request, `${KEYCLOAK_URL}/realms/${REALM}`);
  const health = API_URL ? await probe(request, `${API_URL}/api/health`) : null;
  const up = !!realm?.ok() && !!health?.ok() && !!process.env.KC_ADMIN_CLIENT_ID;
  test.fixme(!up && !(REQUIRE_KC && REQUIRE_BACKEND), 'needs Keycloak (realm japan-trip), KC_ADMIN_CLIENT_ID/SECRET and the backend at E2E_API_URL (keycloak-flow.yml + registration-stack.sh)');
  expect(realm?.ok(), `realm ${REALM}: ${probeReport(`${KEYCLOAK_URL}/realms/${REALM}`)}`).toBe(true);
  expect(health?.ok(), `backend: ${API_URL ? probeReport(`${API_URL}/api/health`) : '(E2E_API_URL unset)'}`).toBe(true);
});

type KcAdmin = {
  createUser: (u: string, p: string | null, email?: string, emailVerified?: boolean) => Promise<void>;
  clearRequiredActions: (u: string) => Promise<void>;
  deleteUser: (u: string) => Promise<void>;
};

async function newAccount(browser: Browser, kcAdmin: KcAdmin, prefix: string, emailVerified = true): Promise<{ username: string; session: RealSession; auth: { Authorization: string } }> {
  const username = uniqueUser(prefix);
  await kcAdmin.createUser(username, THROWAWAY_PASSWORD, undefined, emailVerified);
  await kcAdmin.clearRequiredActions(username);
  const session = await signIn(browser, username, THROWAWAY_PASSWORD);
  return { username, session, auth: { Authorization: `Bearer ${session.tokens.access_token}` } };
}

/** The error answer `name` of the contract: status, body, documented headers. */
async function expectError(res: APIResponse, name: keyof typeof C.errors, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const c: ApiErrorContract = C.errors[name];
  expect(res.status(), `${name}: status (${await res.text()})`).toBe(c.status);
  // RFC 9457 phase 0: a problem (application/problem+json) with the RFC members on top of the legacy ones.
  expect(res.headers()['content-type']).toContain(C.problem.contentType);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toMatchObject({ ...c.body, ...extra, status: c.status });
  const expectedKeys = new Set([...Object.keys(c.body), ...(c.extraBodyKeys ?? []), ...C.problem.members, ...(c.status === 422 ? ['issues'] : [])]);
  expect(Object.keys(body).sort(), `${name}: body keys`).toEqual([...expectedKeys].sort());
  if (c.headers && !Array.isArray(c.headers)) {
    for (const [h, v] of Object.entries(c.headers)) expect(res.headers()[h]).toBe(v);
  }
  if (Array.isArray(c.headers)) for (const h of c.headers) expect(res.headers()[h], `${name}: header ${h}`).toBeTruthy();
  return body;
}

async function expectShape(res: APIResponse, expectedStatus: number, shape: Parameters<typeof shapeDiffs>[1]): Promise<unknown> {
  const text = await res.text();
  expect(res.status(), text).toBe(expectedStatus);
  const body = JSON.parse(text) as { success: boolean; data: unknown };
  expect(body.success).toBe(true);
  expect(shapeDiffs(body.data, shape), `shape of ${text.slice(0, 300)}`).toEqual([]);
  return body.data;
}

const api = (path: string): string => `${API_URL}/api${path}`;

test.describe('Backend contract (what the API fakes encode)', () => {
  test('401: no Authorization header, a non-Bearer scheme and a malformed token (fake: unauthorized option)', async ({ request }) => {
    await expectError(await request.get(api('/trips')), 'unauthorizedMissing');
    await expectError(await request.get(api('/trips'), { headers: { Authorization: 'Basic abc' } }), 'unauthorizedMissing');
    await expectError(await request.get(api('/trips'), { headers: { Authorization: 'Bearer abc.def.ghi' } }), 'unauthorizedInvalid');
    await expectError(await request.patch(api('/users/me'), { data: { name: 'x' } }), 'unauthorizedMissing');
    // Public endpoints and health never ask for a token.
    expect((await request.get(api('/health'))).status()).toBe(200);
  });

  test('401: a genuinely expired Keycloak token is refused with the same invalid_token answer', async ({ browser, kcAdmin, request }) => {
    test.fixme(!MASTER_PW_FILE && !REQUIRE_KC, 'needs KC_MASTER_ADMIN_PASSWORD_FILE (throwaway Keycloak) to shorten the access-token lifespan');
    expect(MASTER_PW_FILE, 'KC_MASTER_ADMIN_PASSWORD_FILE').not.toBe('');
    // The admin client of kcAdmin lives in the same realm: provision the user BEFORE shortening
    // the lifespan, and restore it before the admin client is needed again.
    const username = uniqueUser('contract-api-exp');
    await kcAdmin.createUser(username, THROWAWAY_PASSWORD);
    await kcAdmin.clearRequiredActions(username);
    let session: RealSession | undefined;
    const previous = await setAccessTokenLifespan(request, 1);
    try {
      session = await signIn(browser, username, THROWAWAY_PASSWORD);
    } finally {
      await setAccessTokenLifespan(request, previous);
    }
    try {
      const headers = { Authorization: `Bearer ${session.tokens.access_token}` };
      // Within the second it may still work; once exp passes the backend (no leeway) refuses it.
      await expect.poll(async () => (await request.get(api('/trips'), { headers })).status(), { timeout: 10_000 }).toBe(401);
      await expectError(await request.get(api('/trips'), { headers }), 'unauthorizedInvalid');
    } finally {
      await session.context.close();
      await kcAdmin.deleteUser(username);
    }
  });

  test('403 email_not_verified for an account that has not proven its address; /users/me stays open (fake: verification option)', async ({ browser, kcAdmin, request }) => {
    const account = await newAccount(browser, kcAdmin, 'contract-api-unv', false);
    try {
      const me = await request.get(api('/users/me'), { headers: account.auth });
      const meData = await expectShape(me, apiStatus('meFirstCall'), C.shapes.me) as { email_verified: boolean };
      expect(meData.email_verified).toBe(false);

      await expectError(await request.get(api('/trips'), { headers: account.auth }), 'emailNotVerified');
      await expectError(await request.post(api('/trips'), { headers: account.auth, data: { name: 'x' } }), 'emailNotVerified');
      await expectError(await request.get(api('/trips/1'), { headers: account.auth }), 'emailNotVerified');
      // Public sharing is not gated.
      expect((await request.get(api('/public/trips/00000000-0000-0000-0000-000000000000'))).status()).toBe(404);
    } finally {
      await account.session.context.close();
      await kcAdmin.deleteUser(account.username);
    }
  });

  test('422 validation: flat issues list with a path per field (fake: validationFailure)', async ({ browser, kcAdmin, request }) => {
    const account = await newAccount(browser, kcAdmin, 'contract-api-422');
    try {
      const blank = await expectError(await request.post(api('/trips'), { headers: account.auth, data: { name: '' } }), 'validation');
      const issues = blank['issues'] as Array<Record<string, unknown>>;
      expect(issues.length).toBeGreaterThan(0);
      for (const issue of issues) expect(Object.keys(issue).sort()).toEqual([...C.errors.validation.issueKeys!].sort());
      expect(issues[0]!['path']).toBe('name');

      const reversed = await expectError(
        await request.post(api('/trips'), { headers: account.auth, data: { name: 'x', start_date: '2026-02-10', end_date: '2026-02-01' } }),
        'validation',
      );
      expect((reversed['issues'] as Array<{ path: string }>)[0]!.path).toBe('end_date');

      const notAnObject = await request.post(api('/trips'), { headers: { ...account.auth, 'content-type': 'application/json' }, data: '{nope' });
      await expectError(notAnObject, 'validation');

      const created = await request.post(api('/trips'), { headers: account.auth, data: { name: 'For 422' } });
      const tripId = ((await created.json()) as { data: { id: number } }).data.id;
      const badLat = await expectError(
        await request.post(api(`/trips/${tripId}/destinations`), { headers: account.auth, data: { city_name: 'X', country: 'Y', lat: 999, lng: 1 } }),
        'validation',
      );
      expect((badLat['issues'] as Array<{ path: string }>)[0]!.path).toBe('lat');
    } finally {
      await account.session.context.close();
      await kcAdmin.deleteUser(account.username);
    }
  });

  test('trips, destinations, hotel, days, activities: status, envelope and shape of every call (fake: mockApi + mockTrip)', async ({ browser, kcAdmin, request }) => {
    const owner = await newAccount(browser, kcAdmin, 'contract-api-own');
    const other = await newAccount(browser, kcAdmin, 'contract-api-oth');
    const as = (a: { auth: { Authorization: string } }) => ({ headers: a.auth });
    try {
      // First call provisions the account row (201), later ones are plain reads (200).
      await expectShape(await request.get(api('/users/me'), as(owner)), apiStatus('meFirstCall'), C.shapes.me);
      const me = await expectShape(await request.get(api('/users/me'), as(owner)), C.statuses['me']!, C.shapes.me) as { email_verified: boolean };
      expect(me.email_verified).toBe(true);

      expect(await expectShape(await request.get(api('/trips'), as(owner)), C.statuses['list']!, [C.shapes.tripListItem])).toEqual([]);

      // ACC-01. The export is a file, not an envelope: its top-level keys are the contract.
      const exportRes = await request.get(api('/users/me/export'), as(owner));
      expect(exportRes.status()).toBe(C.statuses['accountExport']);
      expect(exportRes.headers()['cache-control']).toBe('no-store');
      expect(Object.keys((await exportRes.json()) as object).sort()).toEqual(['account', 'exported_at', 'format', 'trips', 'version']);
      // A WRONG typed e-mail never deletes anything. Whether the real token carries a fresh auth_time is only known
      // against a real Keycloak, so both documented refusals are accepted: 403 reauth_required or 422 confirmation_mismatch.
      const refused = await request.delete(api('/users/me'), { ...as(owner), data: { confirm: 'not-the-address@example.invalid' } });
      await expectError(refused, refused.status() === 403 ? 'reauthRequired' : 'confirmationMismatch');
      // ID-D05: a passkey that does not exist is never deleted. Which refusal depends on the deployment: 403 when the token
      // has no recent sign-in, 503 when the backend has no Keycloak service account, 404 when it has both (and the id is unknown).
      const unknownPasskey = await request.delete(api('/users/me/passkeys/00000000-0000-4000-8000-000000000000'), as(owner));
      await expectError(unknownPasskey, ({ 403: 'reauthRequired', 503: 'tryAgainLater', 404: 'passkeyNotFound' } as const)[unknownPasskey.status() as 403 | 503 | 404] ?? 'passkeyNotFound');

      const trip = await expectShape(await request.post(api('/trips'), { ...as(owner), data: { name: 'Contract trip', start_date: '2026-02-01', end_date: '2026-02-10' } }), C.statuses['createTrip']!, C.shapes.trip) as { id: number; public_slug: string; is_public: boolean };
      expect(trip.is_public).toBe(false);
      const base = `/trips/${trip.id}`;

      const dest = await expectShape(
        await request.post(api(`${base}/destinations`), { ...as(owner), data: { city_name: 'Tokyo', country: 'Japan', lat: 35.6762, lng: 139.6503, zoom_level: 13, start_date: '2026-02-01', end_date: '2026-02-05', order_index: 0 } }),
        C.statuses['createDestination']!, C.shapes.destination,
      ) as { id: number; lat: unknown; lng: unknown };
      // Postgres numeric comes back as TEXT: the fake must not hand the app numbers.
      expect(typeof dest.lat).toBe('string');
      expect(typeof dest.lng).toBe('string');
      const destPath = `${base}/destinations/${dest.id}`;

      await expectShape(
        await request.put(api(`${destPath}/hotel`), { ...as(owner), data: { name: 'Hotel', lat: 35.6, lng: 139.6, check_in_date: '2026-02-01', check_out_date: '2026-02-05' } }),
        C.statuses['upsertHotel']!, C.shapes.hotel,
      );
      const day = await expectShape(
        await request.post(api(`${destPath}/days`), { ...as(owner), data: { date: '2026-02-01', label: 'Day 1', color_hex: '#FF6B6B', order_index: 0 } }),
        C.statuses['createDay']!, C.shapes.day,
      ) as { id: number };
      const dayPath = `${destPath}/days/${day.id}`;
      const full = await expectShape(
        await request.post(api(`${dayPath}/activities`), { ...as(owner), data: { name: 'Senso-ji', lat: 35.7148, lng: 139.7967, notes: 'n', is_optional: false, is_generic: false, maps_url: 'https://maps.example/x', order_index: 0 } }),
        C.statuses['createActivity']!, C.shapes.activity,
      ) as { id: number };
      const bare = await expectShape(
        await request.post(api(`${dayPath}/activities`), { ...as(owner), data: { name: 'No coordinates' } }),
        C.statuses['createActivity']!, C.shapes.activity,
      ) as { id: number; lat: unknown; is_optional: boolean };
      expect(bare.lat).toBeNull(); // an activity without a place has null coordinates, not 0
      expect(bare.is_optional).toBe(false);

      // Detail: the whole tree, children inline; list: trip rows only (no destinations key).
      const detail = await expectShape(await request.get(api(base), as(owner)), C.statuses['detail']!, C.shapes.tripDetail) as { destinations: Array<{ hotel: unknown; days: Array<{ activities: unknown[] }> }> };
      expect(detail.destinations[0]!.hotel).not.toBeNull();
      expect(detail.destinations[0]!.days[0]!.activities).toHaveLength(2);
      const list = await expectShape(await request.get(api('/trips'), as(owner)), C.statuses['list']!, [C.shapes.tripListItem]) as Array<Record<string, unknown>>;
      expect(list).toHaveLength(1);
      // The card summary: counts and the ordered route (no destinations key).
      expect(list[0]).toMatchObject({ destination_count: 1, day_count: 1, activity_count: 2 });
      expect(list[0]!['route']).toEqual([{ city_name: 'Tokyo', lat: dest.lat, lng: dest.lng, order_index: 0, start_date: '2026-02-01', end_date: '2026-02-05' }]);

      await expectShape(await request.patch(api(base), { ...as(owner), data: { name: 'Renamed' } }), C.statuses['patch']!, C.shapes.trip);
      await expectShape(await request.patch(api(destPath), { ...as(owner), data: { city_name: 'Tokyo 2' } }), C.statuses['patch']!, C.shapes.destination);
      await expectShape(await request.patch(api(`${dayPath}/activities/${full.id}`), { ...as(owner), data: { name: 'S2' } }), C.statuses['patch']!, C.shapes.activity);
      const reordered = await expectShape(
        await request.post(api(`${dayPath}/activities/reorder`), { ...as(owner), data: { ordered_ids: [bare.id, full.id] } }),
        C.statuses['reorderActivities']!, [C.shapes.activity],
      ) as Array<{ id: number }>;
      expect(reordered.map((a) => a.id)).toEqual([bare.id, full.id]);

      // Ownership: somebody else's trip is a plain 404, not 403 (SEC-22).
      await expectError(await request.get(api(base), as(other)), 'tripNotFound');
      await expectError(await request.patch(api(base), { ...as(other), data: { name: 'mine now' } }), 'tripNotFound');
      await expectError(await request.get(api('/trips/999999'), as(owner)), 'tripNotFound');
      await expectError(await request.get(api('/trips/abc'), as(owner)), 'invalidTripId');
      expect(await expectShape(await request.get(api('/trips'), as(other)), C.statuses['list']!, [C.shapes.tripListItem])).toEqual([]);

      // Public sharing: by slug (a UUID, not the numeric id), no token, no user_id.
      await expectError(await request.get(api(`/public/trips/${trip.public_slug}`)), 'tripNotFound'); // still private
      // F8: turning sharing on rotates the slug (a link from before the flip never works), so the live link is the one the PATCH answers.
      const published = await expectShape(await request.patch(api(base), { ...as(owner), data: { is_public: true } }), C.statuses['patch']!, C.shapes.trip) as { public_slug: string };
      expect(published.public_slug).not.toBe(trip.public_slug);
      await expectError(await request.get(api(`/public/trips/${trip.public_slug}`)), 'tripNotFound');
      await expectShape(await request.get(api(`/public/trips/${published.public_slug}`)), 200, publicTripShape);
      await expectError(await request.get(api('/public/trips/abc')), 'invalidSlug');

      // Deletes: 200 with a message (not 204), children first.
      const deleted = async (res: APIResponse, what: keyof typeof C.deleteMessages): Promise<void> => {
        expect(res.status()).toBe(C.statuses['delete']);
        expect(await res.json()).toEqual({ success: true, message: C.deleteMessages[what] });
      };
      await deleted(await request.delete(api(`${dayPath}/activities/${full.id}`), as(owner)), 'activity');
      await deleted(await request.delete(api(dayPath), as(owner)), 'day');
      await expectShape(await request.get(api(`${destPath}/hotel`), as(owner)), 200, C.shapes.hotel);
      await deleted(await request.delete(api(`${destPath}/hotel`), as(owner)), 'hotel');
      await expectError(await request.get(api(`${destPath}/hotel`), as(owner)), 'hotelNotFound');
      await deleted(await request.delete(api(destPath), as(owner)), 'destination');
      await deleted(await request.delete(api(base), as(owner)), 'trip');
      await expectError(await request.get(api(base), as(owner)), 'tripNotFound');
    } finally {
      for (const account of [owner, other]) {
        await account.session.context.close();
        await kcAdmin.deleteUser(account.username);
      }
    }
  });

  test('429: the per-user trip-creation limit answers rate_limited with Retry-After (last: it burns the limit of a throwaway account)', async ({ browser, kcAdmin, request }) => {
    const account = await newAccount(browser, kcAdmin, 'contract-api-429');
    try {
      // POLICIES.tripCreatePerUser (30/h) is checked before validation, so empty bodies (422, no rows
      // written) count too and the burn is cheap. The per-IP limit (60/h) stays out of reach.
      const post = (): Promise<APIResponse> => request.post(api('/trips'), { headers: account.auth, data: {} });
      let limited: APIResponse | undefined;
      for (let i = 0; i < 40 && !limited; i++) {
        const res = await post();
        if (res.status() === 429) limited = res;
        else expect(res.status()).toBe(C.errors.validation.status);
      }
      expect(limited, 'a 429 within 40 requests').toBeDefined();
      const body = await expectError(limited!, 'rateLimited');
      expect(body['retryAfter']).toBeGreaterThan(0);
      expect(Number(limited!.headers()['retry-after'])).toBe(body['retryAfter']);
      // Other endpoints of the same account keep answering.
      const apiOk: APIRequestContext = request;
      expect((await apiOk.get(api('/trips'), { headers: account.auth })).status()).toBe(200);
    } finally {
      await account.session.context.close();
      await kcAdmin.deleteUser(account.username);
    }
  });
});
