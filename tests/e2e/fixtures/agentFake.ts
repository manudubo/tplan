import { expect, type Page, type Request, type Route } from '@playwright/test';
import { mockTripStore, emptyTrip, type TripStore } from './mockTripStore';
import { mockKeycloakLoggedIn } from './mockKeycloak';
import { stubMapThirdParty } from './mockThirdParty';

/**
 * The planner agent turned on for one page (round 3 item 2): GET /api/agent/status 200, one run that proposes two changes
 * (with markup in the model's text, which must render as text) and its accept. Used by trip-edit-agent.spec.ts and the
 * "ask AI" case of layoutDialogs.ts. Without it the fakes answer /api/agent/** with 404, like the real server while off.
 */

export const KEY = 'AIzaFAKE-e2e-agent-key-0123456789';
export const HOSTILE = '<img src=x onerror="window.__pwned=1">';

const kyoto = emptyTrip({
  destinations: [{
    id: 12, trip_id: 1, city_name: 'Kyoto', country: 'Japan', start_date: '2026-02-24', end_date: '2026-02-25',
    lat: 35.0116, lng: 135.7681, zoom_level: 12, order_index: 0, hotel: null,
    days: [
      {
        id: 21, date: '2026-02-24', label: null, color_hex: null, order_index: 0,
        activities: [{ id: 31, name: 'Kinkaku-ji', address: null, lat: 35.0394, lng: 135.7292, notes: HOSTILE, time: null, maps_url: null, is_optional: false, is_generic: false, order_index: 0, version: 1 }],
      },
      { id: 22, date: '2026-02-25', label: null, color_hex: null, order_index: 1, activities: [] },
    ],
  }],
});

const PROPOSAL = {
  id: 5, trip_id: 1, status: 'pending', created_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-02T00:00:00Z', decided_at: null,
  rationales: [`Spread the days ${HOSTILE}`],
  ops: [
    { op: 'move_place', placeId: 31, ifMatch: 1, targetDayId: 22 },
    { op: 'add_place', dayId: 21, name: `Nishiki Market ${HOSTILE}`, time: '12:00', notes: null },
  ],
};

export interface AgentFake { runs: Request[]; accepts: Request[] }

/** The editor on a Kyoto trip, with the agent on or off. The agent's routes are added after the store's, so they win. */
export async function openWithAgent(page: Page, on: boolean): Promise<{ store: TripStore; agent: AgentFake }> {
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  const store = await mockTripStore(page, { trips: [kyoto] });
  const agent: AgentFake = { runs: [], accepts: [] };
  if (on) {
    await page.route(/\/api\/agent\//, async (route: Route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname.replace(/^.*?\/api/, '');
      if (path === '/agent/status') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { available: true, providers: ['gemini', 'openai', 'openrouter'], max_request_chars: 1500 } }) });
      }
      if (path === '/agent/trips/1/runs' && req.method() === 'POST') {
        agent.runs.push(req);
        return route.fulfill({
          status: 201, contentType: 'application/json',
          body: JSON.stringify({ success: true, data: { run: { id: 9, trip_id: 1, provider: 'gemini', model: 'gemini-3.6-flash', status: 'done', steps: 3, final: `Two changes ${HOSTILE}`, calls: [] }, proposal: PROPOSAL } }),
        });
      }
      if (path === '/agent/proposals/5/accept' && req.method() === 'POST') {
        agent.accepts.push(req);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { proposal: { id: 5, status: 'accepted' }, applied: [] } }) });
      }
      return route.fulfill({ status: 404, contentType: 'application/problem+json', body: JSON.stringify({ success: false, code: 'not_found', error: 'Not found' }) });
    });
  }
  await page.goto('trip-edit.html?tripId=1#route');
  await expect(page.locator('#te-workspace')).toBeVisible();
  await expect(page.locator('#te-shell')).toHaveCount(0);
  return { store, agent };
}

/** Opens the sheet and asks: resolves when the proposal is on screen. */
export async function askForChanges(page: Page): Promise<void> {
  await page.locator('#te-tool-agent').click();
  const sheet = page.getByRole('dialog', { name: 'Ask AI for changes' });
  await expect(sheet).toBeVisible();
  await sheet.getByLabel('Your API key').fill(KEY);
  await sheet.getByLabel('What should change?').fill('Spread the sights over both days');
  await sheet.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(sheet.locator('.te-agent-title')).toHaveText('Proposal: 2 changes');
}
