import type { Plugin } from 'vite';
import { execFileSync } from 'child_process';
import { normalizeCommit, versionJson, VERSION_FILE } from './versionFile.mjs';

// Deployed commit (audit 2026-12-12, annex 14): every build writes dist/version.json with the commit it
// was built from, so anyone can tell which code a site runs without logging in to the server:
//
//   curl -s https://HOST/version.json      ->  {"commit":"<40 hex>"}
//
// Source of the commit, first match wins:
//   APP_COMMIT   an explicit value
//   GITHUB_SHA   set by GitHub Actions for the Pages build
//   git          `git rev-parse HEAD` in the working copy, for a local build
// The self-hosted proxy image has no .git: it rewrites the file after the build from its APP_COMMIT build
// arg (deploy/selfhost/frontend/Dockerfile), so a new commit does not redo the Vite build.
// Anything that is not 7 to 40 hex characters becomes "unknown", so a stray value never reaches the page.
// No build time is written: the same commit builds the same file, which keeps builds reproducible.
// The service worker never stores this file (public/sw.js isVersionFile), so it always shows the live build.

export { normalizeCommit, versionJson, VERSION_FILE };

function gitHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
  } catch {
    return null;
  }
}

export function resolveCommit(env: Record<string, string | undefined>, readGit: () => string | null = gitHead): string {
  return normalizeCommit(env['APP_COMMIT']) ?? normalizeCommit(env['GITHUB_SHA']) ?? normalizeCommit(readGit()) ?? 'unknown';
}

export function buildInfoPlugin(env: Record<string, string | undefined> = process.env, readGit?: () => string | null): Plugin {
  return {
    name: 'tplan-build-info',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: VERSION_FILE, source: versionJson(resolveCommit(env, readGit)) });
    },
  };
}
