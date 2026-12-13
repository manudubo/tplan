import { defineConfig, devices } from '@playwright/test';

// Opt-in incident probes, deliberately outside the normal suite: two assertions expose
// unfixed product bugs. No production service or real account is used.
export default defineConfig({
  testDir: './probes',
  testMatch: 'mobile-session-2026-10-19.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: 'line',
  outputDir: '../test-results/mobile-incident',
  use: {
    baseURL: 'http://localhost:5173/tplan/',
    serviceWorkers: 'block',
    screenshot: 'only-on-failure',
    trace: 'off',
    ...devices['iPhone 13'],
    defaultBrowserType: 'chromium',
    browserName: 'chromium',
  },
});
