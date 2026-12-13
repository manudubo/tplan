// The app address the login theme links to when Keycloak has no client in the request.
//
//   node tests/e2e/fixtures/idp-theme/app-url.mjs          checks theme.properties (exit 1 on drift)
//   node tests/e2e/fixtures/idp-theme/app-url.mjs --write  stores it in theme.properties
//
// WHY: pages such as "You are already logged in", the logout confirmation and
// login-actions/restart are served without a client, so `client.baseUrl` is empty there and the
// page used to be a dead end. The theme falls back to `properties.jpAppUrl`, which is derived
// from config/deploy-defaults.json (pagesOrigin + appBasePath), the single source of truth that
// terraform/keycloak and deploy/selfhost already read. A fork edits that file and re-runs
// `--write`; idp-theme-static.spec.ts fails when the two drift apart.
//
// theme.properties lives next to login/resources, not inside it, so editing jpAppUrl does not
// change the jpAssetVersion hash (asset-version.mjs hashes resources/ only).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import themeDir from './theme-dir.cjs';

const ROOT = themeDir.ROOT;
// The theme under test: IDP_THEME (default japan-trip), see theme-dir.cjs.
const PROPS = path.join(themeDir.LOGIN_DIR, 'theme.properties');
const DEFAULTS = path.join(ROOT, 'config/deploy-defaults.json');

/** <pagesOrigin><appBasePath>, e.g. https://manudubo.github.io/tplan/ (exactly one slash between). */
export function computeAppUrl(defaultsFile = DEFAULTS) {
  const { pagesOrigin, appBasePath } = JSON.parse(fs.readFileSync(defaultsFile, 'utf8'));
  return `${String(pagesOrigin).replace(/\/+$/, '')}/${String(appBasePath).replace(/^\/+/, '')}`;
}

export function recordedAppUrl(propsFile = PROPS) {
  return /^jpAppUrl=(\S*)$/m.exec(fs.readFileSync(propsFile, 'utf8'))?.[1] ?? null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // --defaults <file> / --props <file>: work on copies (the tests simulate a fork without touching the repo)
  const opt = (name, fallback) => (process.argv.includes(name) ? path.resolve(process.argv[process.argv.indexOf(name) + 1]) : fallback);
  const defaultsFile = opt('--defaults', DEFAULTS);
  const propsFile = opt('--props', PROPS);
  const want = computeAppUrl(defaultsFile);
  if (process.argv.includes('--write')) {
    const src = fs.readFileSync(propsFile, 'utf8');
    if (!/^jpAppUrl=.*$/m.test(src)) throw new Error('theme.properties has no jpAppUrl= line to update');
    fs.writeFileSync(propsFile, src.replace(/^jpAppUrl=.*$/m, `jpAppUrl=${want}`));
    console.log(want);
  } else {
    const have = recordedAppUrl(propsFile);
    console.log(have === want ? want : `DRIFT: theme.properties has ${have}, config/deploy-defaults.json gives ${want} (run with --write)`);
    process.exitCode = have === want ? 0 : 1;
  }
}
