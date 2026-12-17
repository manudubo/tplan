// Generates the IdP's design tokens from ONE file (WP-06).
//
//   node scripts/gen-idp-tokens.mjs           checks every generated region (exit 1 on drift)
//   node scripts/gen-idp-tokens.mjs --write   regenerates them, then the login theme's jpAssetVersion
//
// Source: config/design-tokens.json. Outputs (only the marked region of each is touched):
//   login.css / account.css   between `jp-tokens:begin <consumer>` and `jp-tokens:end` comments
//   email/html/template.ftl   between the `jp-tokens:begin` / `jp-tokens:end` FreeMarker comments
//   config/email-theme.json   written whole (backend/src/email/layout.ts mirrors it by hand and
//                             backend/src/email/email-theme.test.ts fails when that copy drifts)
// WHY: the same vocabulary was copied by hand into four places. A generated region cannot be
// edited by accident: frontend/tests/idp-tokens.test.ts runs this check.
// The login theme caches resources for 30 days, so --write re-runs asset-version.mjs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE = path.join(ROOT, 'config/design-tokens.json');
export const EMAIL_JSON = path.join(ROOT, 'config/email-theme.json');
// Generator of the newest CLONE only (clone-and-version policy): japan-trip (v1), japan-trip-v2, japan-trip-v3, japan-trip-v4 and japan-trip-v5 keep their tokens as they are.
export const THEME = 'japan-trip-v6';
export const EMAIL_FTL = path.join(ROOT, 'keycloak/themes', THEME, 'email/html/template.ftl');
const ASSET_VERSION = path.join(ROOT, 'tests/e2e/fixtures/idp-theme/asset-version.mjs');

export function loadSource(file = SOURCE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The value of a token for a consumer and scheme; undefined when that scheme keeps the light value. */
function value(src, consumer, name, scheme) {
  const own = src.consumers[consumer].overrides[name] ?? src.tokens[name];
  if (!own) throw new Error(`design-tokens.json: unknown token "${name}"`);
  return scheme === 'light' ? own.light : own.dark;
}

export function renderCss(src, consumer) {
  const c = src.consumers[consumer];
  const lines = (scheme, indent) =>
    c.tokens
      .map((name) => {
        const v = value(src, consumer, name, scheme);
        if (v === undefined) return null;
        const note = scheme === 'light' ? src.tokens[name].note : undefined;
        return `${indent}--jp-${name}: ${v};${note ? ` /* ${note} */` : ''}`;
      })
      .filter(Boolean);
  const head =
    consumer === 'login'
      ? ['  color-scheme: light dark;', '', `  --jp-font: ${c.font};`, `  --jp-radius: ${src.radius};`, '']
      : [`  --jp-font: ${c.font};`];
  return [
    `/* jp-tokens:begin ${consumer} (generated from config/design-tokens.json by scripts/gen-idp-tokens.mjs: do not edit) */`,
    ':root {',
    ...head,
    ...lines('light', '  '),
    '}',
    '',
    '@media (prefers-color-scheme: dark) {',
    '  :root {',
    ...lines('dark', '    '),
    '  }',
    '}',
    '/* jp-tokens:end */',
  ].join('\n');
}

function resolveColor(src, ref, scheme) {
  if (!ref.startsWith('@')) return ref;
  const t = src.tokens[ref.slice(1)];
  if (!t) throw new Error(`design-tokens.json: unknown token ${ref}`);
  const v = scheme === 'light' ? t.light : (t.dark ?? t.light);
  if (!/^#[0-9a-f]{6}$/i.test(v)) throw new Error(`design-tokens.json: ${ref} is "${v}"; e-mail needs opaque #rrggbb`);
  return v;
}

/** config/email-theme.json as an object (key order is the one layout.ts mirrors). */
export function renderEmailTheme(src, comment) {
  const { colors, ...rest } = src.email;
  const resolve = (scheme) => Object.fromEntries(Object.entries(colors[scheme]).map(([k, v]) => [k, resolveColor(src, v, scheme)]));
  return { $comment: comment, ...rest, light: resolve('light'), dark: resolve('dark') };
}

/** email-theme.json keeps its compact layout (one line per small object). */
function formatEmailJson(t) {
  const inline = (o) => `{ ${Object.entries(o).map(([k, v]) => `"${k}": ${JSON.stringify(v)}`).join(', ')} }`;
  const scheme = (o) => `{\n${Object.entries(o).map(([k, v]) => `    "${k}": ${JSON.stringify(v)}`).join(',\n')}\n  }`;
  return `{
  "$comment": ${JSON.stringify(t.$comment)},
  "brand": ${JSON.stringify(t.brand)},
  "maxWidth": ${t.maxWidth},
  "font": {
    "sans": ${JSON.stringify(t.font.sans)},
    "mono": ${JSON.stringify(t.font.mono)}
  },
  "size": ${inline(t.size)},
  "space": ${inline(t.space)},
  "radius": ${t.radius},
  "light": ${scheme(t.light)},
  "dark": ${scheme(t.dark)}
}
`;
}

const MARK = (consumer) => new RegExp(`/\\* jp-tokens:begin ${consumer} [\\s\\S]*?/\\* jp-tokens:end \\*/`);
const FTL_MARK = /<#-- jp-tokens:begin -->\s*<#assign jp = [\s\S]*?>\s*<#-- jp-tokens:end -->/;

/** Every output as { file, current, wanted }. */
export function outputs(src = loadSource()) {
  const out = [];
  for (const consumer of Object.keys(src.consumers)) {
    const file = path.join(ROOT, src.consumers[consumer].file);
    const current = fs.readFileSync(file, 'utf8');
    if (!MARK(consumer).test(current)) throw new Error(`${file} has no jp-tokens:begin ${consumer} region`);
    out.push({ file, current, wanted: current.replace(MARK(consumer), () => renderCss(src, consumer)) });
  }
  const jsonText = fs.readFileSync(EMAIL_JSON, 'utf8');
  const theme = renderEmailTheme(src, JSON.parse(jsonText).$comment);
  const { $comment: _c, ...plain } = theme;
  const ftl = fs.readFileSync(EMAIL_FTL, 'utf8');
  if (!FTL_MARK.test(ftl)) throw new Error(`${EMAIL_FTL} has no jp-tokens region`);
  out.push({ file: EMAIL_JSON, current: jsonText, wanted: formatEmailJson(theme) });
  out.push({
    file: EMAIL_FTL,
    current: ftl,
    wanted: ftl.replace(FTL_MARK, () => `<#-- jp-tokens:begin -->\n<#assign jp = ${JSON.stringify(plain)}>\n<#-- jp-tokens:end -->`),
  });
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes('--write');
  const drifted = outputs().filter((o) => o.current !== o.wanted);
  if (write) {
    for (const o of drifted) fs.writeFileSync(o.file, o.wanted);
    if (drifted.some((o) => o.file.endsWith('login.css'))) execFileSync(process.execPath, [ASSET_VERSION, '--write'], { stdio: 'inherit', env: { ...process.env, IDP_THEME: THEME } });
    console.log(drifted.length ? `regenerated: ${drifted.map((o) => path.relative(ROOT, o.file)).join(', ')}` : 'already up to date');
  } else if (drifted.length) {
    console.log(`DRIFT: ${drifted.map((o) => path.relative(ROOT, o.file)).join(', ')} differ from config/design-tokens.json (run: node scripts/gen-idp-tokens.mjs --write)`);
    process.exitCode = 1;
  } else {
    console.log('IdP tokens are up to date');
  }
}
