import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

export default defineConfig({
  test: {
    globals: true,
    // Source-scanning guard tests (i18n catalogs, areas) take seconds alone and
    // exceed the 5 s default when the full suite runs in parallel under load.
    testTimeout: 20000,
    // The dashboard tests of create-trip errors and double submits exercise the waiting path; the optimistic path has its own tests
    // (optimistic-create.test.ts, dashboard-create-optimistic.test.ts) that switch it on.
    env: { VITE_SPANISH_UI: 'true', VITE_FEATURE_OPTIMISTIC_CREATE: 'off' },
    // The default. A file that touches no DOM says `// @vitest-environment node` on its first line and skips building
    // one (about 1.5 s a file; audit 2026-12-12 QA-10, guarded by tests/vitest-environments.test.ts).
    environment: 'jsdom',
    setupFiles: ['tests/setup.ts'],
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/types/**', 'src/data/**'],
    },
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
});
