#!/usr/bin/env node
/**
 * MAIL-02: render every e-mail of the project to static files and (optionally) screenshot them.
 *
 *   node scripts/email-preview.mjs [--out DIR] [--shots] [--keycloak-only | --backend-only]
 *
 *   DIR/keycloak/NAME.LANG.html|txt   every Keycloak e-mail (keycloak/themes/$IDP_THEME/email, default japan-trip)
 *   DIR/keycloak-hostile/...          same, every user-controlled value replaced by an XSS payload
 *   DIR/backend/otp-PURPOSE.LANG.html|txt|json   the backend OTP e-mail (backend/src/email)
 *   DIR/backend/security-notice-KIND.LANG.html|txt  the "your password was changed" notice (change, recovery)
 *   DIR/index.html                    all of it, with subjects, and the screenshots when --shots
 *   DIR/shots/NAME.LANG.SCHEME.WIDTH.png   light/dark at 375 and 600 px (--shots, Chromium)
 *
 * Keycloak mails are rendered by FreeMarker (the engine Keycloak uses) through
 * scripts/email-preview/KcEmailHarness.java, which feeds the templates the same model
 * Keycloak does. Needs a JDK (11+) and freemarker-2.3.32.jar: $FREEMARKER_JAR, or the one in
 * $KC_HOME/lib/lib/main/, or a download from Maven Central (sha256-pinned) into the OS temp dir.
 * The backend mails come from backend/src/email/otp-message.ts bundled with esbuild.
 * Real Keycloak output was compared with the harness (docs/design/EMAIL-TEMPLATES.md).
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import themeDir from '../tests/e2e/fixtures/idp-theme/theme-dir.cjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// IDP_THEME picks the theme directory (default japan-trip): tests/e2e/fixtures/idp-theme/theme-dir.cjs
const THEME_EMAIL = themeDir.EMAIL_DIR;
const HARNESS = path.join(ROOT, 'scripts/email-preview/KcEmailHarness.java');
const FREEMARKER_VERSION = '2.3.32';
const FREEMARKER_SHA256 = '04d65ec1bde6cea20e3495d5e78ef96ab774d9936434861d3254bd88e7e94f92';
const FREEMARKER_URL = `https://repo1.maven.org/maven2/org/freemarker/freemarker/${FREEMARKER_VERSION}/freemarker-${FREEMARKER_VERSION}.jar`;

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** $FREEMARKER_JAR, else $KC_HOME's, else a pinned download cached in the OS temp dir. */
export async function ensureFreemarkerJar() {
  if (process.env.FREEMARKER_JAR) return process.env.FREEMARKER_JAR;
  if (process.env.KC_HOME) {
    const dir = path.join(process.env.KC_HOME, 'lib/lib/main');
    const jar = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => /^org\.freemarker\.freemarker-.*\.jar$/.test(f)) : undefined;
    if (jar) return path.join(dir, jar);
  }
  const cache = path.join(os.tmpdir(), 'japan-trip-email-preview');
  const jar = path.join(cache, `freemarker-${FREEMARKER_VERSION}.jar`);
  if (fs.existsSync(jar) && sha256(jar) === FREEMARKER_SHA256) return jar;
  fs.mkdirSync(cache, { recursive: true });
  const res = await fetch(FREEMARKER_URL);
  if (!res.ok) throw new Error(`could not download ${FREEMARKER_URL}: HTTP ${res.status} (set FREEMARKER_JAR or KC_HOME)`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = crypto.createHash('sha256').update(bytes).digest('hex');
  if (got !== FREEMARKER_SHA256) throw new Error(`freemarker jar sha256 mismatch: ${got}`);
  fs.writeFileSync(jar, bytes);
  return jar;
}

/** Renders every Keycloak e-mail (html + text, es + en). Returns the subjects. */
export async function renderKeycloak({ out, hostile = false }) {
  const jar = await ensureFreemarkerJar();
  const dir = path.join(out, hostile ? 'keycloak-hostile' : 'keycloak');
  fs.rmSync(dir, { recursive: true, force: true });
  const args = ['-cp', jar, HARNESS, THEME_EMAIL, dir, ...(hostile ? ['--hostile'] : [])];
  try {
    execFileSync('java', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, JAVA_TOOL_OPTIONS: '' } });
  } catch (err) {
    throw new Error(`java harness failed:\n${err.stderr?.toString() ?? err.message}`);
  }
  return JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
}

/** Renders the backend e-mails: the OTP e-mail (3 purposes) and the password-changed notice (2 kinds), x es/en. */
export async function renderBackend({ out }) {
  const { build } = await import('esbuild');
  const bundle = path.join(os.tmpdir(), `japan-trip-otp-message-${process.pid}.mjs`);
  await build({
    entryPoints: [path.join(ROOT, 'backend/src/email/otp-message.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: bundle,
    logLevel: 'silent',
  });
  const { buildOtpMessage } = await import(pathToFileURL(bundle).href);
  fs.rmSync(bundle, { force: true });
  // PWD-NOTIFY-01: the "your password was changed" notice (change with origin + sessions, recovery).
  const noticeBundle = path.join(os.tmpdir(), `japan-trip-security-notice-${process.pid}.mjs`);
  await build({
    entryPoints: [path.join(ROOT, 'backend/src/email/security-notice.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: noticeBundle,
    logLevel: 'silent',
  });
  const { buildPasswordChangedMessage } = await import(pathToFileURL(noticeBundle).href);
  fs.rmSync(noticeBundle, { force: true });
  const dir = path.join(out, 'backend');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const index = [];
  for (const lang of ['es', 'en']) {
    for (const purpose of ['login', 'email_verify', 'recovery']) {
      const m = buildOtpMessage(purpose, '482916', lang, 10);
      const name = `otp-${purpose}`;
      fs.writeFileSync(path.join(dir, `${name}.${lang}.html`), m.html);
      fs.writeFileSync(path.join(dir, `${name}.${lang}.txt`), m.text);
      index.push({ name, lang, subject: m.subject });
    }
    const at = new Date('2026-10-15T14:03:12Z'); // fixed so output is reproducible
    const recoverUrl = 'https://manudubo.github.io/tplan/recover.html';
    for (const [name, input] of [
      ['security-notice-change', { kind: 'change', network: '203.0.x.x', device: 'Firefox (Linux)', sessions: 'ended' }],
      ['security-notice-recovery', { kind: 'recovery', sessions: 'not_applicable' }],
    ]) {
      const m = buildPasswordChangedMessage({ ...input, lang, at, recoverUrl });
      fs.writeFileSync(path.join(dir, `${name}.${lang}.html`), m.html);
      fs.writeFileSync(path.join(dir, `${name}.${lang}.txt`), m.text);
      index.push({ name, lang, subject: m.subject });
    }
  }
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(index, null, 2));
  return index;
}

/** Light/dark at 375 and 600 px. Needs @playwright/test and its Chromium. */
export async function screenshots({ out, sets }) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  const shots = path.join(out, 'shots');
  fs.mkdirSync(shots, { recursive: true });
  try {
    for (const scheme of ['light', 'dark']) {
      for (const width of [375, 600]) {
        const ctx = await browser.newContext({ colorScheme: scheme, viewport: { width, height: 800 }, deviceScaleFactor: 1 });
        const page = await ctx.newPage();
        for (const { dir, items } of sets) {
          for (const { name, lang } of items) {
            await page.setContent(fs.readFileSync(path.join(out, dir, `${name}.${lang}.html`), 'utf8'));
            await page.screenshot({ path: path.join(shots, `${dir}-${name}.${lang}.${scheme}.${width}.png`), fullPage: true });
          }
        }
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
}

/** The part of an HTML mail between <style> and </style>. */
export const styleBlock = (html) => /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';

function writeIndex(out, sections, withShots) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const rows = sections
    .flatMap(({ dir, items }) =>
      items.map(
        (i) =>
          `<tr><td>${dir}</td><td>${i.name}</td><td>${i.lang}</td><td>${esc(i.subject)}</td>` +
          `<td><a href="${dir}/${i.name}.${i.lang}.html">html</a> <a href="${dir}/${i.name}.${i.lang}.txt">text</a>` +
          (withShots
            ? ` ${['light', 'dark'].flatMap((s) => [375, 600].map((w) => `<a href="shots/${dir}-${i.name}.${i.lang}.${s}.${w}.png">${s}-${w}</a>`)).join(' ')}`
            : '') +
          '</td></tr>',
      ),
    )
    .join('\n');
  fs.writeFileSync(
    path.join(out, 'index.html'),
    `<!doctype html><meta charset="utf-8"><title>E-mail preview</title><style>body{font:14px system-ui;margin:24px}td,th{padding:4px 10px;text-align:left;border-bottom:1px solid #ddd}</style>` +
      `<h1>E-mail preview</h1><table><tr><th>source</th><th>mail</th><th>lang</th><th>subject</th><th>files</th></tr>${rows}</table>`,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const out = path.resolve(arg('--out') ?? path.join(os.tmpdir(), 'japan-trip-email-preview'));
  fs.mkdirSync(out, { recursive: true });
  const sections = [];
  if (!argv.includes('--backend-only')) {
    sections.push({ dir: 'keycloak', items: await renderKeycloak({ out }) });
    await renderKeycloak({ out, hostile: true });
  }
  if (!argv.includes('--keycloak-only')) sections.push({ dir: 'backend', items: await renderBackend({ out }) });
  const shots = argv.includes('--shots');
  if (shots) await screenshots({ out, sets: sections });
  writeIndex(out, sections, shots);
  console.log(`E-mail preview written to ${out}/index.html`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
