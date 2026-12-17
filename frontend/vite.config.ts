import { defineConfig, loadEnv } from 'vite';
import { resolve } from 'path';
import { swVersionPlugin } from './build/swVersionPlugin';
import { cspPlugin } from './build/cspPlugin';
import { bootGuardPlugin } from './build/bootGuardPlugin';
import { i18nFirstPaintPlugin } from './build/i18nFirstPaintPlugin';
import { signupGatePlugin } from './build/signupGatePlugin';
import { todayManifestPlugin } from './build/todayManifestPlugin';
import { mobileMetaPlugin } from './build/mobileMetaPlugin';
import { speculationRulesPlugin } from './build/speculationRules';
import { viewTransitionExpectPlugin } from './build/viewTransitionExpect';
import { authPreloadPlugin } from './build/authPreloadPlugin';
import { buildInfoPlugin } from './build/buildInfoPlugin';
import { BUILD_TARGET } from './build/buildTarget';
import { resolveBase } from './build/basePath';
import { unsetEnvDefines } from './build/optionalEnv';

export default defineConfig(({ mode }) => ({
  // Unset build switches become `undefined` instead of a copy of the env object per chunk (build/optionalEnv.ts).
  define: unsetEnvDefines(loadEnv(mode, __dirname, 'VITE_')),
  // GitHub Pages path by default; VITE_BASE=/ for the self-hosted frontend (build/basePath.ts).
  base: resolveBase(process.env),
  plugins: [mobileMetaPlugin(), speculationRulesPlugin(), viewTransitionExpectPlugin(), bootGuardPlugin(), i18nFirstPaintPlugin(), cspPlugin(), signupGatePlugin(), todayManifestPlugin(), swVersionPlugin(), authPreloadPlugin(), buildInfoPlugin()],

  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  
  build: {
    // Explicit browser floor (build/buildTarget.ts, package.json browserslist): esbuild lowers syntax to it
    // and the CSS target follows, instead of the implicit 'esnext' that lowered nothing.
    target: [...BUILD_TARGET],
    cssTarget: [...BUILD_TARGET],
    outDir: 'dist',
    sourcemap: false,
    // Oxc (Vite 8 default): about 1.3% less gzip than esbuild on this app, and no extra devDependency.
    minify: 'oxc',
    rolldownOptions: {
      input: {
        // Existing static city pages — kept for full backwards compatibility
        main: resolve(__dirname, 'index.html'),
        tokyo: resolve(__dirname, 'tokyo.html'),
        nagoya: resolve(__dirname, 'nagoya.html'),
        takayama: resolve(__dirname, 'takayama.html'),
        kyoto: resolve(__dirname, 'kyoto.html'),
        osaka: resolve(__dirname, 'osaka.html'),
        naoshima: resolve(__dirname, 'naoshima.html'),
        hakone: resolve(__dirname, 'hakone.html'),
        tokyo2: resolve(__dirname, 'tokyo2.html'),
        // New dynamic pages
        dashboard: resolve(__dirname, 'dashboard.html'),
        trip: resolve(__dirname, 'trip.html'),
        profile: resolve(__dirname, 'profile.html'),
        recover: resolve(__dirname, 'recover.html'),
        privacy: resolve(__dirname, 'privacy.html'),
        'account-deleted': resolve(__dirname, 'account-deleted.html'),
        'trip-edit': resolve(__dirname, 'trip-edit.html'),
        // Dev and test only: dist/dev/styleguide.html, built when VITE_STYLEGUIDE=1 (docs/practices/visual-baselines.md). It sits
        // in a folder of its own so the tests that list the product pages (frontend/*.html) never see it, and it is not in
        // the service worker's lists, the manifest or any link.
        ...(process.env['VITE_STYLEGUIDE'] === '1' ? { styleguide: resolve(__dirname, 'dev/styleguide.html') } : {}),
      },
      output: {
        // Rolldown gives the app's own session module (src/auth/keycloak.ts) a chunk of its own, named after
        // the file. The keycloak-js library chunk is also named `keycloak-*`, and the e2e spec "anonymous
        // pages load no keycloak-js" (tests/e2e/auth-lazy-anon.spec.ts) tells them apart by that name: keep
        // the app module out of the `keycloak-*` namespace. (Vite 5 had merged it into the Navbar chunk.)
        chunkFileNames(chunk) {
          const appSession = /[\\/]src[\\/]auth[\\/]keycloak\.ts$/;
          const isApp = (chunk.facadeModuleId && appSession.test(chunk.facadeModuleId)) || chunk.moduleIds.some((id) => appSession.test(id));
          return isApp ? 'assets/authSession-[hash:7].js' : 'assets/[name]-[hash:7].js';
        },
        // Vite 8 (Rolldown) dropped the object form of manualChunks (the build throws): codeSplitting
        // keeps Leaflet in its own chunk, as before.
        codeSplitting: {
          groups: [{ name: 'leaflet', test: /node_modules[\\/]leaflet[\\/]/ }],
        },
      },
    },
  },
  
  server: {
    port: 5173,
  },

  preview: {
    port: 5173,
  },
}));
