/**
 * Tests of the spike, run with the frontend's own Vitest (nothing new installed):
 *   cd spikes/svelte-profile && VITE_FEATURE_SVELTE_PROFILE=1 ../../frontend/node_modules/.bin/vitest run
 */
import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  plugins: [svelte({ compilerOptions: { css: 'external', runes: true } })],
  // The browser build of Svelte (mount); the default in a Node process is the server one.
  resolve: { alias: { '@': resolve(__dirname, '../../frontend/src') }, conditions: ['browser'] },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.ts'],
    env: { VITE_SPANISH_UI: 'true' },
  },
});
