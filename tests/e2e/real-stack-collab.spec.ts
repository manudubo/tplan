import { expect, test } from './fixtures/kc-admin';
import { staleTripStatus } from './fixtures/contracts';
import type { APIRequestContext, Browser, BrowserContext, Page } from '@playwright/test';
import {
  API_URL, PASSWORD, auth, bearerOf, cleanupRealStack, createTripViaApi, newBrowserContext, requireRealStack, signInWithPassword,
  trackBearer, uniqueEmail, withoutWebAuthn,
} from './fixtures/realStackApp';
import type { Api } from './fixtures/realStackApp';
import postgres from 'postgres';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';

/**
 * REAL-STACK COLLABORATION (audit 2026-12-12, QA-02): two and three real people on one trip, through the real Keycloak, the
 * real backend and Postgres, and the built frontend. The hermetic specs (collab-fakes, trip-edit-resilience,
 * mobile-change-queue) only ever meet a stateless fake; here the owner invites in the editor, the editor accepts with its
 * own token and edits in its own browser, the owner sees the change, and a save on top of somebody else's save is refused
 * (409 stale_trip), said on screen and recovered by reloading. The API part pins the If-Match policy between two people:
 * 428 without it on shared rows, the trip's own facts honour If-Match and the order of places requires it (both versioned since SV-04),
 * a move honours a stale version, and a viewer is refused (403) and offered no edit button.
 *
 * Same preconditions, guard, users and hygiene as real-stack-trips.spec.ts (fixme locally without the stack, required
 * with CI_KEYCLOAK=1 + CI_BACKEND=1 in keycloak-flow.yml's real-stack block; one worker). Nothing here changes realm settings.
 * Not run where it was written (no Docker, no browsers): only type-checked.
 */

test.describe.configure({ mode: 'default' });
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });
test.setTimeout(150_000);

const STALE = /someone else changed this trip|alguien más cambió este viaje/i;

interface Person { email: string; context: BrowserContext; page: Page; token: () => Promise<string> }

/** A Keycloak user created by the admin API, signed in through the app's own Sign in in a browser of its own. */
async function person(browser: Browser, kcAdmin: { createUser: (u: string, p: string) => Promise<void>; clearRequiredActions: (u: string) => Promise<void> }, prefix: string, opened: BrowserContext[]): Promise<Person> {
  const email = uniqueEmail(prefix);
  await kcAdmin.createUser(email, PASSWORD);
  // New users get the passkey-enrolment required action by default; these sign in with the password.
  await kcAdmin.clearRequiredActions(email);
  const context = await newBrowserContext(browser);
  opened.push(context);
  const page = await context.newPage();
  await stubMapThirdParty(page);
  await stubWidgetApis(page);
  await withoutWebAuthn(page);
  const bearer = trackBearer(page);
  // Signing in provisions the account's row (GET /users/me), so an invitation to this address finds it. "Signed in" shows in the
  // nav before the dashboard's own GET /api/users/me has answered, so wait for that answer: the UPDATE below needs the row.
  const provisioned = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/users/me' && r.status() < 300,
    { timeout: 30_000 },
  );
  await signInWithPassword(page, email, PASSWORD);
  await provisioned;
  const token = () => bearerOf(bearer);
  // An invitation is only taken for an address the app has verified (users.email_verified_at, which the e-mail code sets and the
  // Keycloak flag does not), so the row is marked the way that code would, after sign-in has provisioned it.
  const db = postgres(process.env['POSTGRES_URL']!);
  try {
    const marked = await db`UPDATE users SET email_verified_at = now() WHERE lower(email) = ${email.toLowerCase()} AND email_verified_at IS NULL RETURNING id`;
    expect(marked, `the app row of ${email}`).toHaveLength(1);
  } finally {
    await db.end();
  }
  return { email, context, page, token };
}

async function data<T>(res: { status(): number; text(): Promise<string>; json(): Promise<unknown> }, status: number): Promise<T> {
  expect(res.status(), await res.text()).toBe(status);
  return ((await res.json()) as Api<T>).data as T;
}

interface Tree { tripId: number; destId: number; dayId: number; day2Id: number; actId: number; act2Id: number }

/** A trip with one stop, two days and two places on the first, made with the owner's real token. */
async function tripTree(request: APIRequestContext, token: string, name: string): Promise<Tree> {
  const tripId = await createTripViaApi(request, token, name);
  const base = `${API_URL}/api/trips/${tripId}`;
  const h = auth(token);
  const dest = await data<{ id: number }>(await request.post(`${base}/destinations`, { headers: h, data: { city_name: 'Kyoto', country: 'Japan', lat: 35.0116, lng: 135.7681, order_index: 0, start_date: '2026-08-01', end_date: '2026-08-02' } }), 201);
  const day = await data<{ id: number }>(await request.post(`${base}/destinations/${dest.id}/days`, { headers: h, data: { date: '2026-08-01', order_index: 0 } }), 201);
  const day2 = await data<{ id: number }>(await request.post(`${base}/destinations/${dest.id}/days`, { headers: h, data: { date: '2026-08-02', order_index: 1 } }), 201);
  const act = await data<{ id: number }>(await request.post(`${base}/destinations/${dest.id}/days/${day.id}/activities`, { headers: h, data: { name: 'Fushimi Inari', lat: 34.9671, lng: 135.7727, order_index: 0 } }), 201);
  const act2 = await data<{ id: number }>(await request.post(`${base}/destinations/${dest.id}/days/${day.id}/activities`, { headers: h, data: { name: 'Gion', lat: 35.0037, lng: 135.7788, order_index: 1 } }), 201);
  return { tripId, destId: dest.id, dayId: day.id, day2Id: day2.id, actId: act.id, act2Id: act2.id };
}

/** The invitee answers its own invitation with its own token (never a link): the trip shows up in its list as accepted. */
async function accept(request: APIRequestContext, token: string, tripId: number): Promise<void> {
  const list = await data<Array<{ id: number; trip_id: number }>>(await request.get(`${API_URL}/api/trips/invitations`, { headers: auth(token) }), 200);
  const invitation = list.find((i) => i.trip_id === tripId);
  expect(invitation, `an invitation to trip ${tripId}`).toBeTruthy();
  expect((await request.post(`${API_URL}/api/trips/invitations/${invitation!.id}/accept`, { headers: auth(token) })).status()).toBe(200);
}

/** The place as the API has it now. */
async function placeOf(request: APIRequestContext, token: string, t: Tree, actId = t.actId): Promise<{ name: string; version: number; day_id: number }> {
  const trip = await data<{ destinations: Array<{ days: Array<{ activities: Array<{ id: number; name: string; version: number; day_id: number }> }> }> }>(
    await request.get(`${API_URL}/api/trips/${t.tripId}`, { headers: auth(token) }), 200);
  const found = trip.destinations.flatMap((d) => d.days).flatMap((d) => d.activities).find((a) => a.id === actId);
  expect(found, `place ${actId}`).toBeTruthy();
  return found!;
}

const cityUrl = (t: Tree) => `trip-edit.html?tripId=${t.tripId}#city/${t.destId}/2026-08-01`;

/** Rename the first place of the day in the editor and wait for the save's answer (the editor saves by itself). */
async function renameFirstPlace(page: Page, t: Tree, name: string): Promise<number> {
  const field = page.locator('#activity-list .te-act-name').first();
  await expect(field).toBeVisible();
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/activities/${t.actId}`));
  await field.fill(name);
  await field.blur();
  return (await saved).status();
}

test.describe('Real-stack collaboration (two real people on one trip)', () => {
  test.beforeEach(async ({ request, browserName, baseURL }) => {
    await requireRealStack(request, browserName, baseURL);
  });

  // Every user deleted, also when a test timed out (its own `finally` may not have run).
  test.afterEach(async () => {
    await cleanupRealStack();
  });

  test('1. the owner invites in the editor, the editor accepts and renames a place, the owner sees it; then both save the same place: the second gets the conflict on screen and Reload shows the first one', async ({ browser, request, kcAdmin }) => {
    const opened: BrowserContext[] = [];
    try {
      const owner = await person(browser, kcAdmin, 'rs-collab-owner', opened);
      const editor = await person(browser, kcAdmin, 'rs-collab-editor', opened);
      const t = await tripTree(request, await owner.token(), 'A trip for two');

      // The owner invites from the editor's Share step.
      await owner.page.goto(`trip-edit.html?tripId=${t.tripId}#share`);
      await expect(owner.page.locator('#collab-form')).toBeVisible();
      await owner.page.locator('#collab-email').fill(editor.email);
      await owner.page.locator('#collab-role').selectOption('editor');
      const invited = owner.page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/trips/${t.tripId}/collaborators`));
      await owner.page.locator('#collab-send').click();
      expect((await invited).status(), 'the invitation is taken (202)').toBe(202);

      // Before accepting, the trip is not the invitee's: a 404 like any stranger's.
      expect((await request.get(`${API_URL}/api/trips/${t.tripId}`, { headers: auth(await editor.token()) })).status()).toBe(404);
      await accept(request, await editor.token(), t.tripId);
      const asEditor = await data<{ role: string; permissions: string[] }>(await request.get(`${API_URL}/api/trips/${t.tripId}`, { headers: auth(await editor.token()) }), 200);
      expect(asEditor.role).toBe('editor');
      expect(asEditor.permissions).toContain('edit_content');

      // The editor renames a place in its own browser; the save names the version it saw and is taken.
      await editor.page.goto(cityUrl(t));
      expect(await renameFirstPlace(editor.page, t, 'Fushimi Inari (editor)'), 'the editor\'s save').toBe(200);
      await expect(editor.page.locator('#save-status')).toHaveAttribute('data-state', 'saved');
      const afterEditor = await placeOf(request, await owner.token(), t);
      expect(afterEditor.name).toBe('Fushimi Inari (editor)');
      expect(afterEditor.version, 'the save bumped the version').toBe(2);

      // The owner opens the same day and sees the editor's change.
      // The owner's editor is already open on this trip (the Share step), so going to the day is only a hash change: the
      // editor does not follow other people live, and a reload is how the owner gets the editor's version.
      await owner.page.goto(cityUrl(t));
      await owner.page.reload();
      await expect(owner.page.locator('#activity-list .te-act-name').first()).toHaveValue('Fushimi Inari (editor)');

      // Both pages now hold version 2. The owner saves first (version 3); the editor's next save still says 2.
      expect(await renameFirstPlace(owner.page, t, 'Fushimi Inari (owner)'), 'the owner\'s save').toBe(200);
      expect(await renameFirstPlace(editor.page, t, 'Fushimi Inari (late)'), 'the editor\'s stale save is refused').toBe(staleTripStatus);
      await expect(editor.page.locator('#te-banners')).toContainText(STALE);
      const kept = await placeOf(request, await owner.token(), t);
      expect(kept.name, 'the stale save overwrote nothing').toBe('Fushimi Inari (owner)');
      expect(kept.version).toBe(3);

      // Reload brings the owner's change to the editor and clears the banner; its next save is taken again.
      // Reload asks the server for the trip again; say what that answer holds, so a failure shows which side is stale.
      const refetched = editor.page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/trips/${t.tripId}`);
      await editor.page.locator('#save-reload').click();
      const fresh = await refetched;
      expect(fresh.status(), 'Reload asks the server for the trip').toBe(200);
      const freshName = (await fresh.json() as { data: { destinations: Array<{ days: Array<{ activities: Array<{ id: number; name: string }> }> }> } }).data
        .destinations.flatMap((d) => d.days).flatMap((d) => d.activities).find((a) => a.id === t.actId)?.name;
      expect(freshName, 'the server\'s answer to Reload').toBe('Fushimi Inari (owner)');
      await expect(editor.page.locator('#activity-list .te-act-name').first(), 'the editor shows what the server answered').toHaveValue('Fushimi Inari (owner)');
      await expect(editor.page.locator('#te-banners .te-banner')).toHaveCount(0);
      expect(await renameFirstPlace(editor.page, t, 'Fushimi Inari (after reload)')).toBe(200);
      expect((await placeOf(request, await owner.token(), t)).name).toBe('Fushimi Inari (after reload)');
    } finally {
      for (const c of opened) await c.close();
    }
  });

  test('2. the If-Match policy between two real people: 428 without it on shared rows (editor and owner), 409 on a stale version, the trip itself honours If-Match, the order of places requires it, a move honours a stale version', async ({ browser, request, kcAdmin }) => {
    const opened: BrowserContext[] = [];
    try {
      const owner = await person(browser, kcAdmin, 'rs-policy-owner', opened);
      const editor = await person(browser, kcAdmin, 'rs-policy-editor', opened);
      const t = await tripTree(request, await owner.token(), 'Policy trip');
      const base = `${API_URL}/api/trips/${t.tripId}`;
      const dest = `${base}/destinations/${t.destId}`;
      const place = `${dest}/days/${t.dayId}/activities/${t.actId}`;

      // Alone, the owner may still save without If-Match (one writer).
      expect((await request.patch(dest, { headers: auth(await owner.token()), data: { city_name: 'Kyoto (alone)' } })).status()).toBe(200);

      expect((await request.post(`${base}/collaborators`, { headers: auth(await owner.token()), data: { email: editor.email, role: 'editor' } })).status()).toBe(202);
      await accept(request, await editor.token(), t.tripId);
      const oh = auth(await owner.token());
      const eh = auth(await editor.token());

      // Two writers: a save of a shared row must say what it saw, whoever sends it; a stale or malformed one is refused.
      const noHeaderEditor = await request.patch(dest, { headers: eh, data: { city_name: 'x' } });
      expect(noHeaderEditor.status()).toBe(428);
      expect(((await noHeaderEditor.json()) as Api).code).toBe('precondition_required');
      expect((await request.patch(dest, { headers: oh, data: { city_name: 'x' } })).status(), 'the owner too, once there is an editor').toBe(428);
      expect((await request.delete(place, { headers: eh })).status(), 'a delete too (SV-02)').toBe(428);
      const current = (await placeOf(request, await owner.token(), t)).version;
      const stale = await request.patch(place, { headers: { ...eh, 'If-Match': `"${current + 5}"` }, data: { name: 'stale' } });
      expect(stale.status()).toBe(staleTripStatus);
      expect(((await stale.json()) as Api).code).toBe('stale_trip');
      expect((await request.patch(place, { headers: { ...eh, 'If-Match': String(current) }, data: { name: 'bare' } })).status(), 'If-Match without quotes').toBe(400);
      const good = await request.patch(place, { headers: { ...eh, 'If-Match': `"${current}"` }, data: { name: 'Fushimi (editor)' } });
      expect(good.status()).toBe(200);
      expect(good.headers()['etag'], 'the new version as ETag').toBe(`"${current + 1}"`);

      // The trip's own facts carry a version since SV-04. Only the owner writes them, so If-Match is honoured, never required.
      const tripVersion = (await data<{ version: number }>(await request.get(base, { headers: oh }), 200)).version;
      const staleTrip = await request.patch(base, { headers: { ...oh, 'If-Match': `"${tripVersion + 5}"` }, data: { name: 'Stale' } });
      expect(staleTrip.status()).toBe(staleTripStatus);
      expect(((await staleTrip.json()) as Api).code).toBe('stale_trip');
      const renamed = await request.patch(base, { headers: { ...oh, 'If-Match': `"${tripVersion}"` }, data: { name: 'First' } });
      expect(renamed.status()).toBe(200);
      expect(renamed.headers()['etag'], 'the new version as ETag').toBe(`"${tripVersion + 1}"`);
      expect((await request.patch(base, { headers: oh, data: { name: 'Second' } })).status(), 'without If-Match the owner still saves').toBe(200);
      expect((await data<{ name: string }>(await request.get(base, { headers: eh }), 200)).name).toBe('Second');
      expect((await request.patch(base, { headers: eh, data: { name: 'Editor rename' } })).status(), 'an editor may not change the trip itself').toBe(403);

      // The order of places: versioned by the day's own `order_version` since SV-04, required like the other shared rows.
      const reorder = `${dest}/days/${t.dayId}/activities/reorder`;
      type Order = { destinations: Array<{ days: Array<{ id: number; order_version: number; activities: Array<{ id: number; order_index: number }> }> }> };
      const dayOf = async () => (await data<Order>(await request.get(base, { headers: oh }), 200)).destinations[0]!.days.find((d) => d.id === t.dayId)!;
      const seen = (await dayOf()).order_version;
      expect((await request.post(reorder, { headers: eh, data: { ordered_ids: [t.act2Id, t.actId] } })).status(), 'two writers: say what you saw').toBe(428);
      const first = await request.post(reorder, { headers: { ...eh, 'If-Match': `"${seen}"` }, data: { ordered_ids: [t.act2Id, t.actId] } });
      expect(first.status()).toBe(200);
      expect(first.headers()['etag']).toBe(`"${seen + 1}"`);
      const late = await request.post(reorder, { headers: { ...oh, 'If-Match': `"${seen}"` }, data: { ordered_ids: [t.actId, t.act2Id] } });
      expect(late.status(), 'a reorder based on the same old view is stale').toBe(staleTripStatus);
      const day = await dayOf();
      expect([...day.activities].sort((a, b) => a.order_index - b.order_index).map((a) => a.id), 'the first reorder stands').toEqual([t.act2Id, t.actId]);

      // A move honours If-Match when sent (409 on a stale version, nothing moved) and does not need it.
      const now = await placeOf(request, await owner.token(), t);
      const move = `${place}/move`;
      expect((await request.post(move, { headers: { ...eh, 'If-Match': `"${now.version + 3}"` }, data: { target_day_id: t.day2Id } })).status()).toBe(staleTripStatus);
      expect((await placeOf(request, await owner.token(), t)).day_id, 'not moved').toBe(t.dayId);
      expect((await request.post(move, { headers: eh, data: { target_day_id: t.day2Id } })).status()).toBe(200);
      const moved = await placeOf(request, await owner.token(), t);
      expect(moved.day_id).toBe(t.day2Id);
      expect(moved.version, 'a move does not bump the version').toBe(now.version);
    } finally {
      for (const c of opened) await c.close();
    }
  });

  test('3. a viewer reads the trip, is refused every write with 403 insufficient_role, and the trip page offers no edit button but says it is view only', async ({ browser, request, kcAdmin }) => {
    const opened: BrowserContext[] = [];
    try {
      const owner = await person(browser, kcAdmin, 'rs-view-owner', opened);
      const viewer = await person(browser, kcAdmin, 'rs-view-viewer', opened);
      const t = await tripTree(request, await owner.token(), 'Look, do not touch');
      expect((await request.post(`${API_URL}/api/trips/${t.tripId}/collaborators`, { headers: auth(await owner.token()), data: { email: viewer.email, role: 'viewer' } })).status()).toBe(202);
      await accept(request, await viewer.token(), t.tripId);
      const vh = auth(await viewer.token());
      const base = `${API_URL}/api/trips/${t.tripId}`;
      const place = `${base}/destinations/${t.destId}/days/${t.dayId}/activities/${t.actId}`;
      const version = (await placeOf(request, await owner.token(), t)).version;

      const asViewer = await data<{ role: string; permissions: string[] }>(await request.get(base, { headers: vh }), 200);
      expect(asViewer.role).toBe('viewer');
      expect(asViewer.permissions).toEqual(['read']);
      const writes: Array<[string, string, unknown?]> = [
        ['PATCH', place, { name: 'viewer' }], ['DELETE', place], ['PATCH', `${base}/destinations/${t.destId}`, { city_name: 'viewer' }],
        ['POST', `${base}/destinations/${t.destId}/days/${t.dayId}/activities`, { name: 'viewer', lat: 1, lng: 1, order_index: 9 }], ['PATCH', base, { name: 'viewer' }],
      ];
      for (const [method, url, body] of writes) {
        // An update or delete says what it saw, so the refusal is the role's and not a missing If-Match; a create says nothing.
        const headers = method === 'POST' ? vh : { ...vh, 'If-Match': `"${version}"` };
        const res = await request.fetch(url, { method, headers, ...(body === undefined ? {} : { data: body }) });
        // The trip has a version now (SV-04), so its PATCH is refused by role like every other write.
        expect(res.status(), `viewer ${method} ${url.replace(API_URL, '')}`).toBe(403);
        expect(((await res.json()) as Api).code).toBe('insufficient_role');
      }
      expect((await request.patch(base, { headers: vh, data: { name: 'viewer' } })).status(), 'and without If-Match').toBe(403);
      expect((await placeOf(request, await owner.token(), t)).name, 'nothing changed').toBe('Fushimi Inari');

      await viewer.page.goto(`trip.html?tripId=${t.tripId}`);
      await expect(viewer.page.locator('#trip-title')).toHaveText('Look, do not touch');
      await expect(viewer.page.locator('#trip-edit-link')).toBeHidden();
      await expect(viewer.page.locator('#trip-role-note')).toBeVisible();
    } finally {
      for (const c of opened) await c.close();
    }
  });
});
