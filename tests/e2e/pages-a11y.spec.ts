import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { mockAccountCredentials, mockAuthFlows } from './fixtures/mockAuthFlows';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { japanTrip, routeOwnerTrip, trip } from './fixtures/mockTripView';
import { AXE, AXE_MISSING, blockingViolations, runAxe } from './fixtures/axe';

/**
 * @qa-noauth Safety net for the UI modernization: axe-core (wcag2a, wcag2aa, wcag21aa, wcag22aa) on
 * the pages no other axe spec reaches: dashboard (with trips), profile, privacy, recover (first step),
 * the trip overview (trip.html with a mocked trip) and account-deleted (both states). Phone (390x844)
 * and desktop (1280x800), light and dark. Keycloak, API and tiles are mocked; the strict
 * "unmodelled route" guard of mockApi stays on. The editor, onboarding, verify and the other recover
 * steps are in editor-a11y.spec.ts and registration-ui-a11y.spec.ts.
 *
 * axe-core is not a dependency of tests/: CI installs the pinned version and runs this spec in security.yml's accessibility
 * job with CI_AXE=1 (fixtures/axe.ts, QA-03); point AXE_CORE_PATH at an axe.min.js to run it elsewhere. A serious or critical
 * violation fails the test; a minor or moderate one is written on it as an `axe-minor` annotation.
 *
 *   cd tests && SKIP_REAL_AUTH=1 AXE_CORE_PATH=<axe.min.js> npx playwright test pages-a11y --project=chromium
 */


/**
 * Rules known to fail today, per state name. Keep empty: record a finding here only with a comment
 * naming the violation and a TODO, so the restyle work removes the entry. Format: { 'state/scheme': ['rule-id'] }.
 */
const KNOWN_ISSUES: Record<string, string[]> = {};

interface State {
  name: string;
  open: (page: Page) => Promise<void>;
}

const STATES: State[] = [
  {
    name: 'dashboard',
    open: async (page) => {
      await mockKeycloakLoggedIn(page);
      // An undated trip is always a card; the dated one may be the banner (it stands in for its card), so both are covered.
      await mockApi(page, { trips: [japanTrip(), trip({ id: 77, name: 'Someday', start_date: null, end_date: null })] });
      await stubMapThirdParty(page);
      await page.goto('dashboard.html');
      await expect(page.locator('#trips-grid .trip-card:not(.trip-card--skeleton)').first()).toBeVisible();
    },
  },
  {
    name: 'profile',
    open: async (page) => {
      await mockKeycloakLoggedIn(page);
      await mockAccountCredentials(page, { passkeys: 1, passwords: 1 });
      await mockApi(page);
      await mockAuthFlows(page, {});
      await page.goto('profile.html');
      await expect(page.locator('#profile-email')).toHaveText('test@example.com');
      await expect(page.locator('#btn-delete-account')).toBeEnabled();
    },
  },
  {
    name: 'privacy',
    open: async (page) => {
      await mockKeycloakLoggedOut(page);
      await page.goto('privacy.html');
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    },
  },
  {
    name: 'recover',
    open: async (page) => {
      await mockKeycloakLoggedOut(page);
      await mockAuthFlows(page, {});
      await page.goto('recover.html?email=ana%40example.com');
      await expect(page.locator('#recover-email')).toBeVisible();
    },
  },
  {
    name: 'trip-view',
    open: async (page) => {
      await mockKeycloakLoggedIn(page);
      await mockApi(page);
      await stubMapThirdParty(page);
      await routeOwnerTrip(page, japanTrip());
      await page.goto('trip.html?tripId=11');
      await expect(page.locator('#overview-cities .city-card')).toHaveCount(5);
      await expect(page.locator('#map .leaflet-marker-icon.custom-marker').first()).toBeVisible();
    },
  },
  {
    name: 'account-deleted',
    open: async (page) => {
      await mockKeycloakLoggedOut(page);
      await page.goto('account-deleted.html');
      await expect(page.locator('#deleted-done')).toBeVisible();
    },
  },
  {
    name: 'account-deleted-pending',
    open: async (page) => {
      await mockKeycloakLoggedOut(page);
      await page.goto('account-deleted.html?pending=1');
      await expect(page.locator('#deleted-pending')).toBeVisible();
    },
  },
];

test.describe('@qa-noauth page accessibility (axe)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  test.fixme(!AXE, AXE_MISSING);

  for (const state of STATES) {
    for (const scheme of ['light', 'dark'] as const) {
      for (const [width, height] of [[390, 844], [1280, 800]] as const) {
        test(`${state.name} ${scheme} ${width}px: no serious or critical violations`, async ({ page }, testInfo) => {
          await page.setViewportSize({ width, height });
          await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
          await state.open(page);

          const known = KNOWN_ISSUES[`${state.name}/${scheme}`] ?? [];
          const violations = blockingViolations(await runAxe(page), testInfo, known);
          expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
        });
      }
    }
  }
});
