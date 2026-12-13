import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockTripStore, emptyTrip } from './fixtures/mockTripStore';
import { UNMODELLED_STATUS } from './fixtures/unmodelled';

/**
 * Every collaboration route (COLLAB-01 and COLLAB-02) is modelled by both fake backends, with the statuses of
 * backend/src/routes/trips.ts, so the unmodelled-route guard never fires for a page that uses them. Hermetic.
 */

const HOST = 'http://localhost:5173/tplan/host.html';
const API = 'http://localhost:8787/api';

async function host(page: Page): Promise<void> {
  await page.route(HOST, (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>host</title>' }));
  await page.goto(HOST);
}

async function call(page: Page, method: string, path: string, data?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return page.evaluate(async ({ url, method, data }) => {
    const res = await fetch(url, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer x', 'if-match': '"1"' }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  }, { url: `${API}${path}`, method, data });
}

const ROUTES: Array<[string, string, unknown, number]> = [
  ['POST', '/trips/1/collaborators', { email: 'a@example.com', role: 'viewer' }, 202],
  ['PATCH', '/trips/1/collaborators/2', { role: 'editor' }, 200],
  ['POST', '/trips/1/collaborators/2/resend', undefined, 200],
  ['DELETE', '/trips/1/collaborators/2', undefined, 200],
  ['DELETE', '/trips/1/membership', undefined, 200],
  ['POST', '/trips/invitations/5/accept', undefined, 200],
  ['POST', '/trips/invitations/5/decline', undefined, 200],
  ['POST', '/trips/invitations/5/block', undefined, 200],
  ['GET', '/trips/invitations/settings', undefined, 200],
  ['PUT', '/trips/invitations/settings', { block_all: true }, 200],
  ['PUT', '/trips/invitations/settings', { email_notifications: false }, 200],
  ['DELETE', '/trips/invitations/blocks/3', undefined, 200],
  ['GET', '/trips/transfers', undefined, 200],
  ['POST', '/trips/transfers/1/accept', undefined, 200],
  ['POST', '/trips/transfers/1/decline', undefined, 200],
  ['POST', '/trips/1/transfer', { collaborator_id: 2 }, 201],
  ['DELETE', '/trips/1/transfer', undefined, 200],
];

test.describe('the fakes model every collaboration route', () => {
  for (const name of ['mockApi', 'mockTripStore'] as const) {
    test(`${name}: statuses of the real routes, nothing flagged`, async ({ page }) => {
      await host(page);
      const handle = name === 'mockApi' ? await mockApi(page) : await mockTripStore(page, { trips: [emptyTrip()] });
      for (const [method, path, body, status] of ROUTES) {
        const res = await call(page, method, path, body);
        expect(res.status, `${method} ${path}`).toBe(status);
      }
      expect(('violations' in handle ? handle.violations : []).length).toBe(0);
    });

    test(`${name}: bad bodies are 422 like the real validators`, async ({ page }) => {
      await host(page);
      if (name === 'mockApi') await mockApi(page); else await mockTripStore(page, { trips: [emptyTrip()] });
      expect((await call(page, 'POST', '/trips/1/collaborators', { email: 'nope', role: 'viewer' })).status).toBe(422);
      expect((await call(page, 'PUT', '/trips/invitations/settings', {})).status).toBe(422);
      expect((await call(page, 'PUT', '/trips/invitations/settings', { block_all: 'yes' })).status).toBe(422);
      expect((await call(page, 'POST', '/trips/1/transfer', {})).status).toBe(422);
    });

    test(`${name}: a verb the real route does not have is still refused`, async ({ page }) => {
      await host(page);
      const handle = name === 'mockApi' ? await mockApi(page, { allowUnmodelled: true }) : await mockTripStore(page, { trips: [emptyTrip()], allowUnmodelled: true });
      expect((await call(page, 'GET', '/trips/1/transfer')).status).toBe(UNMODELLED_STATUS);
      expect('violations' in handle ? handle.violations.length : 0).toBeGreaterThan(0);
    });
  }
});
