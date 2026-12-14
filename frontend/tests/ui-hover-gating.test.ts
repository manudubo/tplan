// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Mobile rule (docs/mobile-enhancement, WP-01): a visual `:hover` must sit inside `@media (hover: hover)`,
 * otherwise a tap leaves the hover style stuck on touch screens (iOS above all). Focus and active styles are
 * not gated. Sheets listed here are fully gated; the other stylesheets in src/styles are gated by the package
 * that owns them and join this list when they do.
 */
const SHEETS = [
  'src/styles/core.css',
  'src/styles/landing.css',
  'src/styles/auth-ui.css',
  'src/styles/print.css',
  'src/styles/city.css',
  'src/styles/itinerary-rows.css',
  'src/styles/city-widgets.css',
  'src/styles/trip-city.css',
  'src/styles/today-now.css',
  'src/styles/map.css',
  'src/styles/account.css',
  'src/styles/trip-edit.css',
  'src/styles/trip-edit-activity.css',
  'src/styles/trip-edit-transit.css',
  'src/styles/trip-edit-share.css',
  'src/styles/budget.css',
  'src/styles/trip-view.css',
  'src/styles/dashboard.css',
  'src/styles/ai-planner.css',
  'src/styles/sheet.css',
  'src/modules/inAppBanner.css',
];

const root = resolve(__dirname, '..');

/** Every style rule with the at-rule preludes that enclose it. Comments are dropped first. */
function rules(css: string): { selector: string; stack: string[] }[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: { selector: string; stack: string[] }[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') {
      const prelude = text.slice(start, i).trim();
      if (prelude.startsWith('@')) stack.push(prelude);
      else out.push({ selector: prelude, stack: [...stack] });
      // A style rule has no nested blocks here: skip to its end.
      if (!prelude.startsWith('@')) {
        const end = text.indexOf('}', i);
        i = end;
      }
      start = i + 1;
    } else if (ch === '}') {
      stack.pop();
      start = i + 1;
    } else if (ch === ';' && stack.length === 0) {
      start = i + 1;
    }
  }
  return out;
}

describe('hover gating', () => {
  it.each(SHEETS)('%s has hover rules and every one is inside @media (hover: hover)', (file) => {
    const all = rules(readFileSync(resolve(root, file), 'utf8'));
    const hovers = all.filter((r) => /:hover\b/.test(r.selector));
    if (file.endsWith('core.css')) expect(hovers.length).toBeGreaterThan(10);
    const loose = hovers.filter((r) => !r.stack.some((s) => /^@media\s*\(hover:\s*hover\)/.test(s)));
    expect(loose.map((r) => r.selector)).toEqual([]);
  });

  it('a focus style is never hidden behind the hover query', () => {
    const all = rules(readFileSync(resolve(root, 'src/styles/core.css'), 'utf8'));
    const mixed = all.filter(
      (r) => r.stack.some((s) => /hover:\s*hover/.test(s)) && /:focus/.test(r.selector),
    );
    expect(mixed.map((r) => r.selector)).toEqual([]);
  });
});
