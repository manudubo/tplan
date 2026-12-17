// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * Owner rule: NO component has rounded corners (`--jp-radius: 0`). This reads the UI sources
 * (CSS, TS, HTML, Keycloak FTL/CSS) and fails on any non-zero border radius, a Tailwind-style
 * `rounded*` class, a JS `borderRadius`, or a rounded clip-path, so a rounded corner cannot come back.
 *
 * Allowed values: 0, 0px, inherit, var(--jp-radius) (the token is 0), and the email template's
 * `${jp.radius?c}px` (asserted to be 0 below). Vendor CSS (node_modules/leaflet/dist/leaflet.css) is not
 * ours to edit: it is overridden in core.css and that override is asserted at the end.
 */

const REPO = resolve(__dirname, '../..');

/** Files that are allowed to carry a rounded value, each with the reason. Keep it empty if you can. */
const ALLOWLIST: Record<string, string> = {};

const SCAN_ROOTS = ['frontend/src', 'frontend/public', 'keycloak/themes'];
const SCAN_TOP_LEVEL = 'frontend';
const EXT = /\.(css|ts|html|ftl)$/;

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (EXT.test(name)) out.push(full);
  }
  return out;
}

function sources(): string[] {
  const files = SCAN_ROOTS.flatMap((r) => walk(join(REPO, r)));
  for (const name of readdirSync(join(REPO, SCAN_TOP_LEVEL))) {
    if (name.endsWith('.html')) files.push(join(REPO, SCAN_TOP_LEVEL, name));
  }
  return files.filter((f) => !(relative(REPO, f) in ALLOWLIST));
}

/** Drops comments (CSS, JS, HTML, FTL) so prose such as "coordinates rounded to ~1 km" is not read as code. */
export function stripComments(text: string): string {
  return text
    .replace(/<#--[\s\S]*?-->/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

const RADIUS_DECL = /(?:border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius|borderRadius)\s*[:=]\s*((?:\$\{[^}]*\}|[^;}\n])+)/gi;
const ZERO_VALUE = /^(?:["'`]?(?:0|0px|inherit|initial|unset|var\(--jp-radius\)|\$\{jp\.radius\?c\}px)["'`]?|(?:0|0px)(?:\s+(?:0|0px))*)(?:\s*!important)?\s*,?$/;
const ROUNDED_CLASS = /(?<=[\s"'`])rounded(?:-(?:t|b|l|r|s|e|tl|tr|bl|br|sm|md|lg|xl|2xl|3xl|full))*(?:-\[[^\]]+\])?(?=[\s"'`])/g;
const ROUNDED_CLIP = /clip-path\s*:\s*(?:circle|ellipse|inset\([^)]*\bround\b)/gi;

export function findRoundedCorners(text: string): string[] {
  const code = stripComments(text);
  const hits: string[] = [];
  for (const m of code.matchAll(RADIUS_DECL)) {
    const value = m[1]!.trim().replace(/[;,]$/, '').trim();
    if (!ZERO_VALUE.test(value)) hits.push(m[0].trim());
  }
  for (const m of code.matchAll(ROUNDED_CLASS)) hits.push(`class ${m[0]}`);
  for (const m of code.matchAll(ROUNDED_CLIP)) hits.push(m[0]);
  return hits;
}

describe('square corners everywhere (--jp-radius: 0)', () => {
  it('the token itself is 0 in the app and the Keycloak theme', () => {
    for (const f of ['frontend/src/styles/core.css', 'keycloak/themes/japan-trip/login/resources/css/login.css', 'keycloak/themes/japan-trip-v2/login/resources/css/login.css', 'keycloak/themes/japan-trip-v3/login/resources/css/login.css', 'keycloak/themes/japan-trip-v4/login/resources/css/login.css', 'keycloak/themes/japan-trip-v5/login/resources/css/login.css', 'keycloak/themes/japan-trip-v6/login/resources/css/login.css']) {
      expect(readFileSync(join(REPO, f), 'utf8'), f).toMatch(/--jp-radius:\s*0;/);
    }
    for (const t of ['japan-trip', 'japan-trip-v2', 'japan-trip-v3', 'japan-trip-v4', 'japan-trip-v5', 'japan-trip-v6']) {
      expect(readFileSync(join(REPO, `keycloak/themes/${t}/email/html/template.ftl`), 'utf8'), t).toContain('"radius":0');
    }
  });

  it('scans a meaningful number of sources', () => {
    expect(sources().length).toBeGreaterThan(60);
  });

  it('no source declares a rounded corner', () => {
    const offenders: string[] = [];
    for (const file of sources()) {
      for (const hit of findRoundedCorners(readFileSync(file, 'utf8'))) offenders.push(`${relative(REPO, file)}: ${hit}`);
    }
    expect(offenders, `Rounded corners are not allowed (use var(--jp-radius)):\n${offenders.join('\n')}`).toEqual([]);
  });

  it('the guard itself catches what it must (and lets the token through)', () => {
    expect(findRoundedCorners('.a { border-radius: 8px; }')).toHaveLength(1);
    expect(findRoundedCorners('.a { border-radius: 50%; }')).toHaveLength(1);
    expect(findRoundedCorners('.a { border-radius: 999px }')).toHaveLength(1);
    expect(findRoundedCorners('.a { border-radius: 4px 0 0 0; }')).toHaveLength(1);
    expect(findRoundedCorners('.a { border-top-left-radius: 2px; }')).toHaveLength(1);
    expect(findRoundedCorners('el.style.borderRadius = "6px"')).toHaveLength(1);
    expect(findRoundedCorners('<div class="card rounded-lg p-2">')).toHaveLength(1);
    expect(findRoundedCorners('<div class="rounded">')).toHaveLength(1);
    expect(findRoundedCorners('.a { clip-path: circle(50%); }')).toHaveLength(1);
    expect(findRoundedCorners('style="border-radius:${jp.radius?c}px"')).toEqual([]);
    expect(findRoundedCorners('.a { border-radius: var(--jp-radius); }')).toEqual([]);
    expect(findRoundedCorners('.a { border-radius: 0 !important; }')).toEqual([]);
    expect(findRoundedCorners('.a { border-radius: 0; border-radius: 0px }')).toEqual([]);
    expect(findRoundedCorners('/* border-radius: 8px */ // rounded to 1 km')).toEqual([]);
  });

  it('Leaflet vendor corners (zoom bar, layers, popup, tooltip) are overridden to square in core.css', () => {
    const vendor = join(REPO, 'node_modules/leaflet/dist/leaflet.css');
    expect(existsSync(vendor), 'leaflet.css not installed').toBe(true);
    const main = readFileSync(join(REPO, 'frontend/src/styles/core.css'), 'utf8');
    const overrides = [...main.matchAll(/([^{}]+)\{[^{}]*border-radius:\s*0\s*!important[^{}]*\}/g)]
      .flatMap((m) => m[1]!.split(','))
      .map((s) => s.trim().replace(/\s+/g, ' '));
    const tail = (sel: string): string => sel.replace(/:[a-z-]+(\([^)]*\))?/g, '').trim().split(' ').slice(-2).join(' ');
    const css = stripComments(readFileSync(vendor, 'utf8'));
    const missing: string[] = [];
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/border(?:-\w+)*-radius\s*:\s*[1-9]/.test(rule[2]!)) continue;
      for (const sel of rule[1]!.split(',')) {
        const t = tail(sel.trim().replace(/\s+/g, ' '));
        if (!overrides.some((o) => tail(o).endsWith(t) || o.endsWith(t))) missing.push(sel.trim());
      }
    }
    expect(missing, `Leaflet rounded selectors without a square override in core.css:\n${missing.join('\n')}`).toEqual([]);
  });
});
