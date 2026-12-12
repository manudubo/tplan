// @vitest-environment node
/**
 * The in-app browser notice (modules/inAppBanner.ts) is the one place that warns about sign-in inside another
 * app's browser; auth/keycloak.ts login() is not touched. This guards that every entry that can start a login
 * mounts it: through initOfflineBanner() (landing via main.ts, dashboard, profile, trip view, ...) or directly
 * (trip-edit.ts, the only entry with its own banner instead).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (p: string): string => readFileSync(resolve(__dirname, '..', p), 'utf8');

describe('in-app notice reaches every login-capable entry', () => {
  it('initOfflineBanner mounts it only inside an in-app browser', () => {
    const src = read('src/modules/offlineBanner.ts');
    expect(src).toMatch(/if \(isInAppBrowser\(\)\)[^\n]*import\('@\/modules\/inAppBanner'\)/);
  });

  it.each([
    ['index.html (landing)', 'src/main.ts'],
    ['dashboard.html', 'src/pages/dashboard.ts'],
    ['profile.html', 'src/pages/profile.ts'],
    ['trip.html', 'src/pages/tripDetail.ts'],
    ['recover.html', 'src/pages/recover.ts'],
    ['privacy.html', 'src/pages/privacy.ts'],
  ])('%s runs initOfflineBanner', (_page, entry) => {
    expect(read(entry)).toMatch(/initOfflineBanner\(/);
  });

  it('trip-edit.html mounts the notice itself', () => {
    expect(read('src/pages/trip-edit.ts')).toMatch(/isInAppBrowser\(\)\) void import\('@\/modules\/inAppBanner'\)/);
  });

  it('landing page loads main.ts (which runs initOfflineBanner)', () => {
    expect(read('index.html')).toContain('src="/src/main.ts"');
  });
});
