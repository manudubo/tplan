// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * `color-scheme` makes native controls (date and time pickers, selects, scrollbars, autofill) follow the app
 * theme. The theme is a `data-theme` attribute, so the property must be set in both blocks (WP-01, G-07).
 */
const css = readFileSync(resolve(__dirname, '../src/styles/core.css'), 'utf8');

function body(selector: RegExp): string {
  const m = selector.exec(css);
  if (!m) throw new Error(`block not found: ${selector}`);
  const start = css.indexOf('{', m.index) + 1;
  return css.slice(start, css.indexOf('\n}', start));
}

describe('color-scheme', () => {
  it(':root declares light', () => {
    expect(body(/^:root\s*\{/m)).toMatch(/color-scheme:\s*light\s*;/);
  });

  it('[data-theme="dark"] declares dark', () => {
    expect(body(/^\[data-theme="dark"\]\s*\{/m)).toMatch(/color-scheme:\s*dark\s*;/);
  });
});

describe('mobile foundations in core.css', () => {
  it('publishes the shared contract at :root with a 0px default', () => {
    const root = body(/^:root\s*\{/m);
    expect(root).toMatch(/--jp-kb:\s*0px/);
    expect(root).toMatch(/--jp-bottomnav-h:\s*0px/);
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(root).toMatch(new RegExp(`--jp-safe-${side}:\\s*env\\(safe-area-inset-${side},\\s*0px\\)`));
    }
  });

  it('stops iOS from inflating text in landscape', () => {
    expect(css).toMatch(/-webkit-text-size-adjust:\s*100%/);
  });

  it('has no literal font-size below the 12px floor', () => {
    const small = [...css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].filter((m) => parseFloat(m[1]!) < 12);
    expect(small.map((m) => m[0])).toEqual([]);
  });

  it('modals contain their scroll chain', () => {
    expect(css).toMatch(/\.modal\s*\{[^}]*overscroll-behavior:\s*contain/);
  });

  it('a page-height rule always has a vh fallback before the dvh one', () => {
    for (const m of css.matchAll(/(min-height|max-height|height):\s*[^;]*\d+dvh[^;]*;/g)) {
      const before = css.slice(Math.max(0, m.index! - 200), m.index!);
      const prop = m[1]!;
      const fallback = new RegExp(`${prop}:\\s*[^;]*vh[^;]*;\\s*$`).test(before) || /@supports/.test(before.slice(-120));
      expect(fallback, m[0]).toBe(true);
    }
  });
});
