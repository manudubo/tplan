// Which Keycloak theme directory the IdP tests and scripts look at: ONE place (clone-and-version policy,
// docs/practices/keycloak-theme-flow-versioning.md).
//
//   IDP_THEME=japan-trip-v2 npx playwright test idp-theme-static ...     (default: japan-trip)
//
// CommonJS on purpose: Playwright specs (TypeScript, transpiled to CJS) and the .mjs scripts import it alike.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../../..');
const THEMES_DIR = path.join(ROOT, 'keycloak/themes');
const THEME_NAME = process.env.IDP_THEME || 'japan-trip';
if (!/^japan-trip(-v\d+)?$/.test(THEME_NAME)) throw new Error(`IDP_THEME="${THEME_NAME}": expected japan-trip or japan-trip-vN`);
const THEME_DIR = path.join(THEMES_DIR, THEME_NAME);
if (!fs.statSync(THEME_DIR, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`IDP_THEME="${THEME_NAME}": ${THEME_DIR} does not exist`);

module.exports = {
  ROOT,
  THEMES_DIR,
  THEME_NAME,
  THEME_DIR,
  LOGIN_DIR: path.join(THEME_DIR, 'login'),
  EMAIL_DIR: path.join(THEME_DIR, 'email'),
  ACCOUNT_DIR: path.join(THEME_DIR, 'account'),
  /** URL prefixes the captured snapshots may use for the theme's resources (Keycloak puts the theme name in the path). */
  RESOURCE_THEME_NAMES: ['japan-trip', 'japan-trip-v2', 'japan-trip-v3', 'japan-trip-v4', 'japan-trip-v5', 'japan-trip-v6'],
};
