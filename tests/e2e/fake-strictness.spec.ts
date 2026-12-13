import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockTripStore, emptyTrip } from './fixtures/mockTripStore';
import { mockAuthFlows } from './fixtures/mockAuthFlows';
import { UNMODELLED_STATUS } from './fixtures/unmodelled';

/**
 * The fake backends must not turn what they do not know into success (docs/audits/2026-10-15-test-assurance.md,
 * TA-01): POST /trips/1/publish-typo and DELETE /users/me used to answer 200 {success:true}. They now answer 599
 * `mock_unmodelled`, record the request in `violations` and, unless the spec opted in, fail the running test.
 * Hermetic: a stubbed host page on the app origin calls the stubbed API, no app code runs.
 */

const HOST = 'http://localhost:5173/tplan/host.html';
const API = 'http://localhost:8787/api';

async function host(page: Page): Promise<void> {
  await page.route(HOST, (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>host</title>' }));
  await page.goto(HOST);
}

async function call(page: Page, method: string, path: string, data?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return page.evaluate(async ({ url, method, data }) => {
    const res = await fetch(url, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer x' }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  }, { url: `${API}${path}`, method, data });
}

const loud = (answer: { status: number; body: Record<string, unknown> }) => {
  expect(answer.status).toBe(UNMODELLED_STATUS);
  expect(answer.body).toMatchObject({ success: false, code: 'mock_unmodelled' });
};

test.describe('the fakes refuse what they do not model', () => {
  test('mockApi: an invented route and a verb the route does not have answer 599 and are recorded', async ({ page }) => {
    await host(page);
    const calls = await mockApi(page, { allowUnmodelled: true });
    loud(await call(page, 'POST', '/trips/1/publish-typo', {}));
    loud(await call(page, 'PUT', '/users/me'));
    loud(await call(page, 'PUT', '/trips'));
    loud(await call(page, 'PUT', '/trips/1'));
    loud(await call(page, 'DELETE', '/trips/1/destinations'));
    loud(await call(page, 'POST', '/trips/1/destinations/1'));
    loud(await call(page, 'POST', '/public/trips/00000000-0000-0000-0000-000000000000'));
    expect(calls.violations.map((v) => `${v.method} ${v.path}`)).toEqual([
      'POST /trips/1/publish-typo', 'PUT /users/me', 'PUT /trips', 'PUT /trips/1', 'DELETE /trips/1/destinations', 'POST /trips/1/destinations/1',
      'POST /public/trips/00000000-0000-0000-0000-000000000000',
    ]);
  });

  test('mockApi: every route the backend has still works, so nothing modelled is flagged', async ({ page }) => {
    await host(page);
    const calls = await mockApi(page);
    for (const [method, path] of [
      ['GET', '/users/me'], ['PATCH', '/users/me'], ['DELETE', '/users/me'], ['GET', '/users/me/export'], ['GET', '/trips'], ['POST', '/trips'], ['GET', '/trips/1'], ['PATCH', '/trips/1'], ['DELETE', '/trips/1'],
      ['GET', '/trips/1/destinations'], ['POST', '/trips/1/destinations'], ['PATCH', '/trips/1/destinations/1'], ['DELETE', '/trips/1/destinations/1'],
      ['GET', '/trips/1/destinations/1/hotel'], ['PUT', '/trips/1/destinations/1/hotel'], ['DELETE', '/trips/1/destinations/1/hotel'],
      ['GET', '/trips/1/destinations/1/days'], ['POST', '/trips/1/destinations/1/days'], ['PATCH', '/trips/1/destinations/1/days/1'], ['DELETE', '/trips/1/destinations/1/days/1'],
      ['GET', '/trips/1/destinations/1/days/1/activities'], ['POST', '/trips/1/destinations/1/days/1/activities'],
      ['PATCH', '/trips/1/destinations/1/days/1/activities/1'], ['DELETE', '/trips/1/destinations/1/days/1/activities/1'],
      ['POST', '/trips/1/destinations/1/days/1/activities/reorder'],
    ] as const) {
      const answer = await call(page, method, path, method === 'GET' || method === 'DELETE' ? undefined : { name: 'x', ordered_ids: [] });
      expect(answer.status, `${method} ${path}`).not.toBe(UNMODELLED_STATUS);
    }
    expect(calls.violations).toEqual([]);
  });

  test('mockTripStore: the same refusal, and its own routes keep working', async ({ page }) => {
    await host(page);
    const store = await mockTripStore(page, { trips: [emptyTrip()], allowUnmodelled: true });
    loud(await call(page, 'POST', '/trips/1/publish-typo', {}));
    loud(await call(page, 'PUT', '/users/me'));
    loud(await call(page, 'GET', '/somewhere/else'));
    loud(await call(page, 'PUT', '/trips/1'));
    expect(store.violations).toHaveLength(4);
    expect((await call(page, 'GET', '/trips')).status).toBe(200);
    expect(store.violations).toHaveLength(4);
  });

  test('mockAuthFlows: another verb or endpoint under /auth is refused too', async ({ page }) => {
    await host(page);
    const calls = await mockAuthFlows(page, { allowUnmodelled: true });
    loud(await call(page, 'GET', '/auth/email-verify/request'));
    loud(await call(page, 'POST', '/auth/otp-typo', {}));
    expect(calls.violations).toHaveLength(2);
    expect((await call(page, 'POST', '/auth/email-verify/request', {})).status).not.toBe(UNMODELLED_STATUS);
  });

  // `test.fail()`: the test passes only if its body FAILS, i.e. an unmodelled request fails the running test by default.
  test('by default an unmodelled request fails the running test (no opt-in, no green)', async ({ page }) => {
    test.fail();
    await host(page);
    await mockApi(page);
    await call(page, 'POST', '/trips/1/publish-typo', {});
  });
});
