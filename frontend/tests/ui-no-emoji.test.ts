// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * Owner rule: NO emojis on the web. Pictographic characters in UI strings become inline SVG icons
 * (24 viewBox, stroke currentColor) or plain words. Typographic arrows, dashes and the like are
 * fine: only Unicode `Extended_Pictographic` (and emoji presentation / keycap / VS16 sequences) is banned.
 * Comments may use them. This reads the UI sources: frontend (ts, html, css, public) and the Keycloak
 * theme (ftl, properties, css, email).
 */

const REPO = resolve(__dirname, '../..');
// (c) (R) and TM are Extended_Pictographic but text-presentation (the OSM attribution needs the copyright sign).
const EMOJI = /(?![\u00A9\u00AE\u2122])[\p{Extended_Pictographic}\p{Emoji_Presentation}\u{FE0F}\u{20E3}]/u;
const EMOJI_G = new RegExp(EMOJI.source, 'gu');

/** file (repo-relative) -> text that may still contain a pictograph, with the reason. Keep tiny. */
const ALLOWLIST: Array<{ file: string; contains: string; why: string }> = [];

const ROOTS = ['frontend/src', 'frontend/public', 'keycloak/themes'];
const EXT = /\.(ts|html|css|ftl|properties|js|json|svg|webmanifest)$/;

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
  const files = ROOTS.flatMap((r) => walk(join(REPO, r)));
  for (const name of readdirSync(join(REPO, 'frontend'))) {
    if (name.endsWith('.html')) files.push(join(REPO, 'frontend', name));
  }
  return files;
}

/** Comments may mention symbols (CSS, JS, HTML, FTL); string literals and markup may not. */
export function stripComments(text: string): string {
  return text
    .replace(/<#--[\s\S]*?-->/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

export function findEmoji(rel: string, text: string): string[] {
  const hits: string[] = [];
  const lines = stripComments(text).split('\n');
  lines.forEach((line, i) => {
    const found = line.match(EMOJI_G);
    if (!found) return;
    if (ALLOWLIST.some((a) => a.file === rel && line.includes(a.contains))) return;
    hits.push(`${rel}:${i + 1}: ${found.join(' ')}  ${line.trim().slice(0, 80)}`);
  });
  return hits;
}

describe('no emojis in the UI sources', () => {
  it('scans a meaningful number of sources', () => {
    expect(sources().length).toBeGreaterThan(60);
  });

  it('no pictographic character in any UI source (use an inline SVG icon or a word)', () => {
    const offenders = sources().flatMap((f) => findEmoji(relative(REPO, f), readFileSync(f, 'utf8')));
    expect(offenders, `Emojis are not allowed in the UI:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('the allowlist stays tiny and every entry is justified', () => {
    expect(ALLOWLIST.length).toBeLessThanOrEqual(2);
    for (const a of ALLOWLIST) expect(a.why.length).toBeGreaterThan(20);
  });

  it('the matcher catches emoji, flags and keycaps but not typographic symbols', () => {
    for (const bad of ['\u{1F1EF}\u{1F1F5}', '✏️', '\u{1F5FA}', '✅', '❤️', '1️⃣', '\u{1F4CD}']) {
      expect(EMOJI.test(bad), bad).toBe(true);
    }
    for (const ok of ['→', '←', '–', '—', '·', '…', '✓', '▾', 'Cmd', '×']) {
      expect(EMOJI.test(ok), ok).toBe(false);
    }
  });

  it('comments are ignored, strings are not', () => {
    expect(findEmoji('x.ts', '// pin \u{1F4CD}\n/* ✅ */\n<!-- \u{1F5FA} -->')).toEqual([]);
    expect(findEmoji('x.ts', "const a = '\u{1F4CD} here';")).toHaveLength(1);
  });
});
