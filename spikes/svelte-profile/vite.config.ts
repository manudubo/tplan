/**
 * Spike Svelte 5: the profile page only (docs/design/svelte5-spike-perfil.md).
 *
 * Standalone: this folder is not a workspace, the production build (frontend/vite.config.ts) does not know it
 * and frontend/package.json does not list svelte. It reuses the app's modules (API client, auth, i18n, styles,
 * dialogs) by relative path through the same `@` alias, and the same build plugins that touch an HTML page
 * (CSP meta, auth preload, mobile meta, boot guard), so the numbers compare like with like.
 *
 * Two builds:
 *  - `npm run build`           the Svelte version (profile.html of this folder + src/Profile.svelte);
 *  - `npm run build:baseline`  the CURRENT profile page (frontend/profile.html + src/pages/profile.ts) built
 *                              alone with this same config, so the chunking is the same in both.
 *
 * Feature flag: VITE_FEATURE_SVELTE_PROFILE=1 is required (the npm scripts set it). Without it the build refuses,
 * so nothing builds the spike by accident.
 */
import { defineConfig, loadEnv, type PluginOption } from 'vite';
import { resolve } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { cspPlugin } from '../../frontend/build/cspPlugin';
import { bootGuardPlugin } from '../../frontend/build/bootGuardPlugin';
import { mobileMetaPlugin } from '../../frontend/build/mobileMetaPlugin';
import { authPreloadPlugin } from '../../frontend/build/authPreloadPlugin';
import { BUILD_TARGET } from '../../frontend/build/buildTarget';
import { unsetEnvDefines } from '../../frontend/build/optionalEnv';

const FRONTEND = resolve(__dirname, '../../frontend');
const baseline = process.env['SPIKE_BASELINE'] === '1';

export default defineConfig(({ mode }) => {
  if (process.env['VITE_FEATURE_SVELTE_PROFILE'] !== '1') {
    throw new Error('Spike Svelte (perfil): set VITE_FEATURE_SVELTE_PROFILE=1 to build it (npm run build does).');
  }
  const plugins: PluginOption[] = [mobileMetaPlugin(), bootGuardPlugin(), cspPlugin(), authPreloadPlugin()];
  // css: 'external' keeps component styles out of runtime <style> tags (CSP); the components have none anyway.
  if (!baseline) plugins.unshift(svelte({ compilerOptions: { css: 'external', runes: true } }));
  return {
    root: baseline ? FRONTEND : __dirname,
    envDir: FRONTEND,
    publicDir: resolve(FRONTEND, 'public'),
    define: unsetEnvDefines(loadEnv(mode, FRONTEND, 'VITE_')),
    base: './',
    plugins,
    resolve: { alias: { '@': resolve(FRONTEND, 'src') } },
    server: { fs: { allow: [__dirname, FRONTEND] } },
    build: {
      target: [...BUILD_TARGET],
      cssTarget: [...BUILD_TARGET],
      outDir: resolve(__dirname, baseline ? 'dist-baseline' : 'dist'),
      emptyOutDir: true,
      sourcemap: false,
      minify: 'oxc',
      rolldownOptions: {
        input: { profile: resolve(baseline ? FRONTEND : __dirname, 'profile.html') },
        // Measurement only (SPIKE_SPLIT_SVELTE=1): the Svelte runtime in a chunk of its own, to tell it from the view code.
        ...(process.env['SPIKE_SPLIT_SVELTE'] === '1'
          ? { output: { codeSplitting: { groups: [{ name: 'svelte-runtime', test: /node_modules[\\/](svelte|esm-env|clsx)[\\/]/ }] } } }
          : {}),
      },
    },
  };
});
