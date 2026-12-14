/**
 * The deployed commit file (audit 2026-12-12, annex 14): `version.json` at the root of the built site,
 * `{"commit":"<hex>"}`. Shared by the Vite plugin (build/buildInfoPlugin.ts) and the self-hosted proxy
 * image, which rewrites it after the build so a new commit does not redo the Vite build:
 *
 *   node frontend/build/versionFile.mjs frontend/dist "$APP_COMMIT"
 *
 * Anything that is not 7 to 40 hex characters is written as "unknown". The file is under the
 * pre-compression threshold (precompress.mjs MIN_BYTES), so it never gets a stale .br/.gz sidecar.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION_FILE = 'version.json';
const COMMIT_RE = /^[0-9a-f]{7,40}$/;

export function normalizeCommit(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return COMMIT_RE.test(v) ? v : null;
}

export function versionJson(commit) {
  return `${JSON.stringify({ commit: normalizeCommit(commit) ?? 'unknown' })}\n`;
}

export function writeVersionFile(dir, commit) {
  const file = path.join(dir, VERSION_FILE);
  fs.writeFileSync(file, versionJson(commit));
  return file;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, commit] = process.argv.slice(2);
  if (!dir || !fs.statSync(dir).isDirectory()) {
    console.error('usage: node versionFile.mjs <dist dir> [commit]');
    process.exit(2);
  }
  const file = writeVersionFile(dir, commit);
  console.log(`${file}: ${fs.readFileSync(file, 'utf8').trim()}`);
}
