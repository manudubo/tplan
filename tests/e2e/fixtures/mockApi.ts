import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mockTrip, mockUserApiResponse, toTripListItem } from './mockTrip';
import { withoutVersions, activityRow, asListRow, dayRow, destinationRow, hotelRow, tripRow } from './apiRows';
import { collabRoute } from './collabRoutes';
import { apiContract, apiError, apiStatus, validationFailure } from './contracts';
import { rejectUnmodelled, withViolations } from './unmodelled';
import type { Violation, WithViolations } from './unmodelled';
import { answerCityFeed, cityFeedMock, type CityFeedMock } from './mockCityFeed';

export interface ApiCall {
  method: string;
  /** Path below `/api`, without query string, e.g. `/trips/1`. */
  path: string;
  body: unknown;
}

/** The recorded calls, plus the requests the fake does not model (answered 599, see fixtures/unmodelled.ts). */
export type MockApiCalls = WithViolations<ApiCall[]> & {
  /** Raw bodies the page posted to /client-errors (uncaught errors and rejections). Not part of the array members. */
  clientErrors: string[];
};

export interface MockApiOptions {
  /**
   * Requests this fake does not model answer 599 `mock_unmodelled`, are recorded in `calls.violations` and fail the
   * running test (soft assertion). Set this only in a spec that probes them on purpose, and assert on `violations`.
   */
  allowUnmodelled?: boolean;
  /**
   * An uncaught error or rejection in the page is reported to POST /client-errors (modules/clientErrors.ts); by
   * default that fails the running test (soft assertion). Set this only in a spec that provokes one on purpose and
   * assert on `calls.clientErrors` (BUG-LEAFLET-01).
   */
  allowClientErrors?: boolean;
  /** Rows GET /trips/shared serves (trips other people shared with the caller); none by default. */
  sharedTrips?: unknown[];
  /** Rows GET /trips/invitations serves (pending invitations for the caller); none by default. */
  invitations?: unknown[];
  /** What GET /trips/invitations/settings serves (the owners the caller blocked, "block everyone"); nothing blocked by default. */
  invitationBlocks?: { block_all: boolean; email_notifications?: boolean; owners: Array<{ id: number; name: string; created_at: string }> };
  /** Rows GET /trips/transfers serves (ownership offers waiting for the caller); none by default. */
  incomingTransfers?: unknown[];
  /** Trips with their full tree; GET /trips serves them in the list shape (summary, no `destinations`). */
  trips?: unknown[];
  /** Trip returned for GET /trips/:id and /public/trips/:slug. */
  trip?: unknown;
  /** When set, every request answers with this status and an error envelope. */
  failWith?: number;
  /**
   * The first N authenticated calls (everything but /public/ and /auth/) answer 401, then the
   * mock behaves normally; `Infinity` is a backend that refuses every token (audience/issuer
   * mismatch). Counted in `unauthorized.rejected`.
   */
  unauthorized?: { first: number; rejected: number };
  /** Delay (ms) before answering POST /trips — lets specs probe double-submit. */
  createDelayMs?: number;
  /** Status for GET /trips/:id (default 200), e.g. 404 for a trip the user does not own. */
  tripStatus?: number;
  /** Every non-GET request answers 500 (GETs still succeed) — for save-failure paths. */
  failWrites?: boolean;
  /**
   * Extra fields on GET /users/me (e.g. `onboarding: { is_new: true }`, `email_verified`).
   * PATCH /users/me merges the body into it, like the backend, so a spec can read back what
   * the UI persisted (preferences).
   */
  me?: Record<string, unknown>;
  /**
   * While `verified` is false every authenticated call answers 403 `email_not_verified`, as the
   * backend does for an account whose address is not verified. Share the object with
   * mockAuthFlows(), whose confirm endpoint flips it.
   */
  verification?: { verified: boolean };
  /**
   * DELETE /users/me and GET /users/me/export (ACC-01), as the backend answers them. `fresh: false` is a sign-in
   * older than 300 s (403 reauth_required); a wrong typed `confirm` is 422; `outcome` picks 200 deleted, 202
   * deleting, 503 (deployment cannot delete) or 429. A refused deletion changes nothing: `deleted` stays false.
   */
  account?: { fresh?: boolean; outcome?: 'deleted' | 'deleting' | 'unavailable' | 'rate'; exportStatus?: number; deleted?: boolean };
  /**
   * DELETE /users/me/passkeys/:id (ID-D05), as the backend answers it: 403 reauth_required while `account.fresh` is
   * false, 404 for an id that is not in `ids`, 409 last_passkey for the only passkey of an account without a
   * password (`hasPassword`), 409 passkey_busy / 503 / 429 by `outcome`, else 200 and the id leaves `ids`.
   * Share `ids` with mockAccountCredentials(), so the list Keycloak shows follows the deletes.
   */
  passkeys?: {
    ids: string[]; hasPassword?: boolean; outcome?: 'busy' | 'unavailable' | 'rate'; /** The next N delete attempts answer 403 reauth_required (a sign-in older than 300 s), then the sign-in is fresh. */ reauthFirst?: number;
    /**
     * IDP-03 v2, GET /users/me/passkeys: true is the backend with PASSKEYS_FROM_BACKEND on (the list of `ids`); unset is
     * the default deployment, the same 404 not_found as an unknown route, and the page reads Keycloak instead.
     */
    fromBackend?: boolean;
  };
  /** GET /city-feed (news and events on the trip city view): behaviour and recorded requests. Default: a believable answer. */
  cityFeed?: CityFeedMock;
}

const json = (status: number, body: unknown) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

type Tree = Record<string, unknown>;
const asArray = (v: unknown): Tree[] => (Array.isArray(v) ? (v as Tree[]) : []);

/** The stored row `kind` with `id` in a trip tree, if the spec's trip has one (what a PATCH merges into). */
function findInTree(trip: unknown, ids: { dest?: number; day?: number; act?: number }): Tree | undefined {
  const dest = asArray((trip as Tree | undefined)?.['destinations']).find((d) => d['id'] === ids.dest);
  if (ids.day === undefined && ids.act === undefined) return dest;
  const day = asArray(dest?.['days']).find((d) => d['id'] === ids.day);
  if (ids.act === undefined) return day;
  return asArray(day?.['activities']).find((a) => a['id'] === ids.act);
}

const withoutChildren = (row: Tree | undefined, ...children: string[]): Tree => {
  const copy: Tree = { ...(row ?? {}) };
  for (const key of children) delete copy[key];
  return copy;
};

/**
 * Backend mock for specs that run without the Worker. Returns the recorded
 * calls so specs can assert on what the UI actually sent (method, path, body).
 *
 * Every answer follows contracts/api-fidelity.json (statuses, error envelopes, row shapes with
 * numeric-string coordinates): contract-api.spec.ts proves the real backend still answers that and
 * fake-fidelity.spec.ts proves this fake does. Change both together (docs/design/TEST-FIDELITY.md).
 */
export async function mockApi(page: Page, options: MockApiOptions = {}): Promise<MockApiCalls> {
  const violations: Violation[] = [];
  const clientErrors: string[] = [];
  const calls = withViolations([] as ApiCall[], violations) as MockApiCalls;
  Object.defineProperty(calls, 'clientErrors', { value: clientErrors, enumerable: false });
  const unmodelled = (route: import('@playwright/test').Route, method: string, path: string, reason: string) =>
    rejectUnmodelled(route, violations, { method, path, reason }, options.allowUnmodelled);
  const trips = options.trips ?? [mockTrip];
  const trip = options.trip ?? mockTrip;
  let me: Record<string, unknown> = { ...(mockUserApiResponse.data as Record<string, unknown>), ...(options.me ?? {}) };
  let meServed = false;
  const S = apiContract.statuses;
  const feed = options.cityFeed ?? cityFeedMock();

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^.*?\/api/, '');
    // The error reporter (modules/clientErrors.ts) posts here on an uncaught error; the real route answers 204
    // and the page never reads it. Not recorded in `calls` (specs assert on what the UI sends on purpose) but in `calls.clientErrors`.
    if (request.method() === 'POST' && path === '/client-errors') {
      const report = request.postData() ?? '';
      clientErrors.push(report);
      if (!options.allowClientErrors) {
        try {
          expect.soft(report, 'the page reported an uncaught client error (POST /client-errors)').toBe('');
        } catch {
          // Outside a running test (a late report after teardown): it stays recorded in `clientErrors`.
        }
      }
      return route.fulfill({ status: 204 });
    }
    // Field Web Vitals (modules/webVitalsBeacon.ts, only in a build with VITE_WEB_VITALS_BEACON, which production has on):
    // a sample of page loads posts one small body when the page is hidden; the real route answers 204 with an empty body and
    // the page never reads it (backend/src/routes/web-vitals.ts). Not recorded: no spec asserts on what a sample says.
    if (request.method() === 'POST' && path === '/web-vitals') {
      return route.fulfill({ status: 204 });
    }
    // The city view's Wikidata suggestions (modules/suggestions.ts): the real route answers a BARE array, `[]` when the
    // upstream has nothing or is unreachable (backend/src/routes/suggestions.ts), which is what a hermetic run is. The same
    // answer as mockTripStore's; a spec that needs candidates uses that fake.
    if (request.method() === 'GET' && path === '/suggestions') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    }
    // The planner agent (backend routes/agent.ts) is off on the real server unless AI_AGENT_ENABLED: the trip editor asks
    // GET /agent/status once and gets the plain 404 of a missing route. Answered here the same way and not recorded (it is
    // not what a spec asserts on); a spec that turns the agent on routes /api/agent/** itself (trip-edit-agent.spec.ts).
    if (path.startsWith('/agent/')) {
      return route.fulfill({ status: 404, contentType: 'application/problem+json', body: JSON.stringify({ success: false, error: 'Not found', code: 'not_found', status: 404, title: 'Not Found' }) });
    }
    const raw = request.postData();
    let body: unknown = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    calls.push({ method: request.method(), path, body });
    const payload = (body && typeof body === 'object' ? body : {}) as Tree;

    if (options.unauthorized && !path.startsWith('/public/') && !path.startsWith('/auth/')
      && options.unauthorized.rejected < options.unauthorized.first) {
      options.unauthorized.rejected++;
      // No Authorization header at all is a different answer from a header the backend refuses.
      return route.fulfill(apiError(request.headers()['authorization'] ? 'unauthorizedInvalid' : 'unauthorizedMissing'));
    }
    if (options.failWith) {
      if (options.failWith === 429) return route.fulfill({ ...apiError('rateLimited', { retryAfter: 30 }), headers: { 'retry-after': '30' } });
      if (options.failWith === 500) return route.fulfill(apiError('internal'));
      return route.fulfill(json(options.failWith, { success: false, error: 'mock_failure' }));
    }
    if (options.failWrites && request.method() !== 'GET') {
      return route.fulfill(apiError('internal'));
    }
    if (options.verification && !options.verification.verified && !path.startsWith('/public/') && !path.startsWith('/auth/')
      && path !== '/users/me') {
      return route.fulfill(apiError('emailNotVerified'));
    }
    if (path === '/city-feed') {
      if (request.method() !== 'GET') return unmodelled(route, request.method(), path, 'only GET is modelled on /city-feed');
      return answerCityFeed(route, feed);
    }
    if (path === '/users/me/export') {
      if (request.method() !== 'GET') return unmodelled(route, request.method(), path, 'only GET is modelled on /users/me/export');
      if (options.account?.exportStatus === 429) return route.fulfill({ ...apiError('rateLimited', { retryAfter: 30 }), headers: { 'retry-after': '30' } });
      const doc = { format: 'travelmap-export', version: 3, exported_at: '2026-10-28T12:00:00.000Z', account: { email: String(me['email'] ?? ''), name: String(me['name'] ?? ''), created_at: '2026-01-01T00:00:00.000Z', preferences: {}, collaboration: { block_all_invitations: false, collab_emails: true, blocked_owners: [] } }, trips: [] };
      return route.fulfill({
        status: 200,
        contentType: 'application/json; charset=UTF-8',
        headers: { 'content-disposition': 'attachment; filename="travelmap-export-2026-10-28.json"', 'cache-control': 'no-store' },
        body: JSON.stringify(doc, null, 2),
      });
    }
    if (path === '/users/me/passkeys') {
      if (request.method() !== 'GET') return unmodelled(route, request.method(), path, 'only GET is modelled on /users/me/passkeys');
      const pk = options.passkeys ?? { ids: [] };
      if (!pk.fromBackend) return route.fulfill(json(404, { success: false, error: 'Not found', code: 'not_found' }));
      return route.fulfill(json(200, { success: true, data: pk.ids.map((id, i) => ({ id, type: 'webauthn-passwordless', userLabel: `Passkey ${i + 1}`, createdDate: 1_760_000_000_000 + i })) }));
    }
    const passkeyPath = /^\/users\/me\/passkeys\/([^/]+)$/.exec(path);
    if (passkeyPath) {
      if (request.method() !== 'DELETE') return unmodelled(route, request.method(), path, 'only DELETE is modelled on /users/me/passkeys/:id');
      const pk = options.passkeys ?? { ids: [] };
      if (pk.outcome === 'rate') return route.fulfill({ ...apiError('rateLimited', { retryAfter: 3600 }), headers: { 'retry-after': '3600' } });
      if (pk.outcome === 'unavailable') return route.fulfill(apiError('tryAgainLater'));
      if (options.account?.fresh === false || (pk.reauthFirst ?? 0) > 0) {
        if ((pk.reauthFirst ?? 0) > 0) pk.reauthFirst = (pk.reauthFirst ?? 0) - 1;
        return route.fulfill(apiError('reauthRequired'));
      }
      const id = decodeURIComponent(passkeyPath[1]!);
      if (pk.outcome === 'busy') return route.fulfill(apiError('passkeyBusy'));
      if (!pk.ids.includes(id)) return route.fulfill(apiError('passkeyNotFound'));
      if (pk.ids.length <= 1 && !pk.hasPassword) return route.fulfill(apiError('lastPasskey'));
      pk.ids.splice(pk.ids.indexOf(id), 1);
      return route.fulfill(json(S['passkeyDelete']!, { success: true, data: { remaining: pk.ids.length } }));
    }
    if (path === '/users/me' && request.method() === 'DELETE') {
      const acc = options.account ?? {};
      if (acc.outcome === 'rate') return route.fulfill({ ...apiError('rateLimited', { retryAfter: 3600 }), headers: { 'retry-after': '3600' } });
      if (acc.outcome === 'unavailable') return route.fulfill(json(503, { success: false, error: 'try_again_later', code: 'try_again_later' }));
      if (acc.fresh === false) return route.fulfill(apiError('reauthRequired'));
      const typed = typeof payload['confirm'] === 'string' ? payload['confirm'].trim().toLowerCase() : '';
      if (typed === '' || typed !== String(me['email'] ?? '').trim().toLowerCase()) return route.fulfill(apiError('confirmationMismatch'));
      acc.deleted = true;
      const pending = acc.outcome === 'deleting';
      return route.fulfill(json(pending ? S['accountDeletePending']! : S['accountDelete']!, { success: true, data: { state: pending ? 'deleting' : 'deleted' } }));
    }
    if (path === '/users/me') {
      if (request.method() !== 'GET' && request.method() !== 'PATCH') return unmodelled(route, request.method(), path, 'only GET and PATCH are modelled on /users/me');
      if (request.method() === 'PATCH' && body && typeof body === 'object') me = { ...me, ...(body as object) };
      const emailVerified = options.me?.['email_verified'] ?? options.verification?.verified;
      // The first call of an account provisions its row: 201 (200 with API_STATUS_V2, BE-08 point 4); later ones are plain reads.
      const status = request.method() === 'GET' && !meServed ? apiStatus('meFirstCall') : S['me']!;
      if (request.method() === 'GET') meServed = true;
      return route.fulfill(json(status, { success: true, data: emailVerified === undefined ? me : { ...me, email_verified: emailVerified } }));
    }
    if (path === '/trips' && request.method() === 'POST') {
      if (options.createDelayMs) await new Promise((r) => setTimeout(r, options.createDelayMs));
      // Mirror the Worker's Zod schema: a blank name is a 422, never a created trip.
      const name = payload['name'];
      if (typeof name !== 'string' || name.trim() === '') {
        return route.fulfill(validationFailure([{ path: 'name', message: 'String must contain at least 1 character(s)' }]));
      }
      return route.fulfill(json(S['createTrip']!, { success: true, data: tripRow({ ...payload, id: 99 }) }));
    }
    if (path === '/trips') {
      if (request.method() !== 'GET') return unmodelled(route, request.method(), path, 'only GET and POST are modelled on /trips');
      return route.fulfill(json(S['list']!, { success: true, data: trips.map(toTripListItem) }));
    }
    // Collaboration writes (invite, role, remove, resend, leave, answer an invitation): fixtures/collabRoutes.ts.
    const collab = collabRoute(request.method(), path, payload, { blocks: options.invitationBlocks, transfers: options.incomingTransfers });
    if (collab) return route.fulfill(json(collab.status, collab.body));
    // The dashboard's lazily imported "Shared with me" section (collaboration, backend/src/routes/collaboration.ts).
    if (path === '/trips/shared' || path === '/trips/invitations') {
      if (request.method() !== 'GET') return unmodelled(route, request.method(), path, 'only GET is modelled on this route');
      const rows = path === '/trips/shared' ? options.sharedTrips : options.invitations;
      return route.fulfill(json(S['list']!, { success: true, data: rows ?? [] }));
    }
    // The editor's share step: collaborator panel and "Add to calendar" panel (both lazily imported). The caller owns the
    // trip; nobody else is invited and no calendar link exists until a spec turns one on.
    const tripSharing = /^\/trips\/\d+\/(collaborators|calendar)$/.exec(path)?.[1];
    if (tripSharing !== undefined) {
      if (request.method() !== 'GET') return unmodelled(route, request.method(), path, `only GET is modelled on /trips/:id/${tripSharing}`);
      const data = tripSharing === 'collaborators' ? { role: 'owner', owner_name: undefined, collaborators: [] } : { enabled: false };
      return route.fulfill(json(S['detail']!, { success: true, data }));
    }
    const publicSlug = /^\/public\/trips\/([^/]+)$/.exec(path)?.[1];
    if (request.method() === 'GET' && publicSlug !== undefined) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(publicSlug)) return route.fulfill(apiError('invalidSlug'));
      if (options.tripStatus && options.tripStatus !== 200) return route.fulfill(apiError('tripNotFound'));
      // What the real route leaves out: the owner's id, the caller's role and permissions, the legs' booking reference.
      const { user_id: _owner, role: _role, permissions: _permissions, ...visible } = trip as Tree;
      const publicLegs = ((visible['transits'] as Array<Record<string, unknown>> | undefined) ?? []).map(({ reference_code: _ref, price_minor: _price, price_currency: _currency, ...leg }) => leg);
      return route.fulfill(json(S['detail']!, { success: true, data: withoutVersions({ ...visible, transits: publicLegs }) }));
    }
    if (request.method() === 'GET' && /^\/trips\/\d+$/.test(path)) {
      if (options.tripStatus && options.tripStatus !== 200) {
        return route.fulfill(options.tripStatus === 404 ? apiError('tripNotFound') : json(options.tripStatus, { success: false, error: 'mock_failure' }));
      }
      return route.fulfill(json(S['detail']!, { success: true, data: trip }));
    }
    const nested = /^\/trips\/(\d+)\/destinations(?:\/(\d+))?(?:\/(hotel|days)(?:\/(\d+))?(?:\/(activities)(?:\/(\d+|reorder))?)?)?$/.exec(path);
    if (nested) {
      // The verbs the backend routes (backend/src/routes/trips.ts) have per shape; anything else is a request the fake never saw.
      const [, , destIdText, segment, dayIdText, activitiesSegment, actText] = nested;
      const shape = actText === 'reorder' ? 'reorder'
        : activitiesSegment ? (actText ? 'activity' : 'activities')
        : segment === 'days' ? (dayIdText ? 'day' : 'days')
        : segment === 'hotel' ? 'hotel'
        : destIdText ? 'destination' : 'destinations';
      const verbs: Record<string, string[]> = {
        destinations: ['GET', 'POST'], destination: ['PATCH', 'DELETE'], hotel: ['GET', 'PUT', 'DELETE'], days: ['GET', 'POST'],
        day: ['PATCH', 'DELETE'], activities: ['GET', 'POST'], activity: ['PATCH', 'DELETE'], reorder: ['POST'],
      };
      if (!verbs[shape]!.includes(request.method())) return unmodelled(route, request.method(), path, `${shape} accepts ${verbs[shape]!.join('/')}`);
      if (request.method() === 'GET' && shape !== 'hotel') {
        const dest = findInTree(trip, { dest: destIdText === undefined ? undefined : Number(destIdText) });
        const day = findInTree(trip, { dest: Number(destIdText), day: Number(dayIdText) });
        const rows = shape === 'destinations' ? asArray((trip as Tree)['destinations']).map((d) => destinationRow(withoutChildren(d, 'hotel', 'days')))
          : shape === 'days' ? asArray(dest?.['days']).map((d) => dayRow(withoutChildren(d, 'activities')))
          : asArray(day?.['activities']).map((a) => activityRow({ ...a }));
        return route.fulfill(json(S['detail']!, { success: true, data: rows }));
      }
    }
    if (request.method() === 'GET' && nested?.[3] === 'hotel') {
      const hotel = findInTree(trip, { dest: Number(nested[2]) })?.['hotel'];
      return route.fulfill(hotel ? json(200, { success: true, data: hotel }) : apiError('hotelNotFound'));
    }
    // Nested writes (destinations/hotel/days/activities): answer like the Worker, a row per call.
    if (path.startsWith('/trips/') && request.method() !== 'GET' && nested) {
      const [, tripIdText, destIdText, segment, dayIdText, , actText] = nested;
      const tripId = Number(tripIdText);
      const destId = destIdText === undefined ? undefined : Number(destIdText);
      const dayId = dayIdText === undefined ? undefined : Number(dayIdText);
      const created = request.method() === 'POST';
      const fresh = 50 + calls.length;
      const kind = nested[5] === 'activities' && actText !== 'reorder' ? 'activity' : segment === 'days' ? 'day' : segment === 'hotel' ? 'hotel' : 'destination';

      if (request.method() === 'DELETE') {
        return route.fulfill(json(S['delete']!, { success: true, message: apiContract.deleteMessages[kind] }));
      }
      if (actText === 'reorder') {
        const day = findInTree(trip, { dest: destId, day: dayId });
        const stored = asArray(day?.['activities']);
        const ids = (payload['ordered_ids'] as number[] | undefined) ?? [];
        const data = ids.map((id, i) => activityRow({ ...(stored.find((a) => a['id'] === id) ?? { id, day_id: dayId }), order_index: i }));
        return route.fulfill(json(S['reorderActivities']!, { success: true, data }));
      }
      const status = created ? S[kind === 'activity' ? 'createActivity' : kind === 'day' ? 'createDay' : 'createDestination']! : (kind === 'hotel' ? S['upsertHotel']! : S['patch']!);
      const id = created ? fresh : Number((kind === 'activity' ? actText : kind === 'day' ? dayIdText : destIdText) ?? 0);
      const stored = created ? undefined : findInTree(trip, kind === 'activity' ? { dest: destId, day: dayId, act: id } : kind === 'day' ? { dest: destId, day: id } : { dest: destId });
      let row: Tree;
      if (kind === 'activity') row = activityRow({ ...withoutChildren(stored), ...payload, id, day_id: dayId });
      else if (kind === 'day') row = dayRow({ ...withoutChildren(stored, 'activities'), ...payload, id, destination_id: destId });
      else if (kind === 'hotel') row = hotelRow({ ...asObject(stored?.['hotel']), ...payload, id: Number(asObject(stored?.['hotel'])['id'] ?? 1), destination_id: destId });
      else row = destinationRow({ ...withoutChildren(stored, 'hotel', 'days'), ...payload, id, trip_id: tripId });
      return route.fulfill(json(status, { success: true, data: row }));
    }
    if (request.method() === 'PATCH' && /^\/trips\/\d+$/.test(path)) {
      return route.fulfill(json(S['patch']!, { success: true, data: { ...asListRow(trip), ...payload } }));
    }
    if (request.method() === 'DELETE' && /^\/trips\/\d+$/.test(path)) {
      return route.fulfill(json(S['delete']!, { success: true, message: apiContract.deleteMessages.trip }));
    }
    return unmodelled(route, request.method(), path, 'no such route in the fake');
  });

  return calls;
}

function asObject(v: unknown): Tree {
  return v && typeof v === 'object' ? (v as Tree) : {};
}
