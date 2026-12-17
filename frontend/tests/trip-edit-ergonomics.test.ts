// @vitest-environment node
// Editor ergonomics at phone width (docs/design/ux-redesign-v2/06-editor.md): 44px targets also where the pointer reports "fine",
// the title on its own line, Delete apart from Edit, the title of a place row on its own line, room above the bottom bar.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (f: string): string => readFileSync(resolve(__dirname, '../src', f), 'utf8');
const shell = read('styles/trip-edit.css');
const act = read('styles/trip-edit-activity.css');

/** The body of the first rule whose selector text is `selector`. */
function rule(css: string, selector: string): string {
  const i = css.indexOf(selector);
  expect(i, selector).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', i);
  return css.slice(open + 1, css.indexOf('}', open));
}

describe('editor targets on a phone-width window', () => {
  it('the 44px rules are not limited to coarse pointers', () => {
    expect(shell).toMatch(/@media \(pointer: coarse\), \(max-width: 639px\) \{\s*\n\s*\.te-back/);
    const start = act.indexOf('@media (pointer: coarse), (max-width: 639px) {\n  .te-back-btn');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = act.slice(start, act.indexOf('\n}\n', start));
    for (const sel of ['.te-grip { width: 44px; height: 44px; }', '.te-num { width: 44px; height: 44px; }', '.te-icon-btn { width: 44px; height: 44px; min-height: 44px; }', '.te-act-name, .te-act-time, .te-hotel-card input { min-height: 44px; }', '.te-details-btn { min-height: 44px; min-width: 44px; }']) {
      expect(block, sel).toContain(sel);
    }
  });
});

describe('buttons and fields of the editor forms', () => {
  it('every button and text field is 44px high on a phone-width window', () => {
    const start = shell.indexOf('@media (pointer: coarse), (max-width: 639px) {');
    const block = shell.slice(start, shell.indexOf('\n}\n', start));
    expect(block).toContain('.te .btn { min-height: 44px; }');
    expect(block).toMatch(/\.te input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\[type="range"\]\), \.te select \{ min-height: 44px; \}/);
    expect(block).toContain('.te input[type="range"] { min-height: 44px; }');
  });
});

describe('header', () => {
  const phone = shell.slice(shell.indexOf('@media (max-width: 639px) and (not'));
  it('one band: the title (one line) with the save status under it, Share and Budget as 44px buttons on the right', () => {
    const bar = rule(phone, '.te-bar {');
    expect(bar).toContain('display: grid');
    expect(bar).toContain('"title tools" "state tools"');
    expect(rule(phone, '.te-bar-right {')).toContain('grid-area: state');
    expect(rule(phone, '.te-title {')).not.toContain('normal'); // the base rule keeps it on one line with an ellipsis
    expect(rule(shell, '.te-title {')).toContain('text-overflow: ellipsis');
    const tool = rule(phone, '.te-tool {');
    expect(tool).toContain('min-width: 44px');
    // E-04: the word shows under the icon (it was visually hidden, an icon-only button).
    expect(tool).toContain('flex-direction: column');
    const text = rule(phone, '.te-tool-text {');
    for (const hidden of ['clip-path', 'position: absolute', 'width: 1px']) expect(text).not.toContain(hidden);
    expect(rule(phone, '.te-tool.is-current {')).toContain('inset 0 -3px 0'); // the open one has a bar, not only a tone
  });
  it('the save status keeps its words (never colour alone)', () => {
    expect(rule(phone, '.save-text')).not.toContain('display: none');
    expect(rule(phone, '.save-text')).not.toContain('text-overflow');
  });
});

describe('bottom edge', () => {
  it('the editor keeps room for the bottom bar, the home indicator and the keyboard, and focus scrolls above them', () => {
    const pad = /\.te \{ padding-bottom: calc\(([^;]*)\); \}/.exec(shell)![1]!;
    for (const v of ['--jp-bottomnav-h', '--jp-safe-bottom', '--jp-kb']) expect(pad).toContain(v);
    expect(shell).toMatch(/html \{ scroll-padding-bottom: calc\([^;]*--jp-bottomnav-h[^;]*--jp-kb/);
  });
});

describe('route list: Delete apart from the main action', () => {
  it('the main action is a 44px word button and Delete lives in a 44px More menu', () => {
    expect(rule(shell, '.te-dest .te-edit-days-btn {')).toContain('min-height: 44px');
    expect(rule(shell, '.te-dest .te-dest-more {')).toContain('height: 44px');
    expect(rule(shell, '.te-dest-delete {')).toContain('min-height: 44px');
    expect(rule(shell, '.te-dest-menu[hidden] {')).toContain('display: none');
  });
});

describe('place row, narrow list', () => {
  const narrow = act.slice(act.indexOf('@container te-acts (max-width: 479px)'));
  it('the name has the whole first line; handle, number, time, Details and More share the second', () => {
    expect(rule(narrow, '.te-act-name')).toContain('grid-area: 1 / 1 / 2 / -1');
    expect(rule(narrow, '.te-grip')).toContain('grid-area: 2 / 1');
    expect(rule(narrow, '.te-num')).toContain('grid-area: 2 / 2');
    expect(rule(narrow, '.te-act-time')).toContain('grid-area: 2 / 3');
    expect(rule(narrow, '.te-details-btn')).toContain('grid-area: 2 / 4');
    expect(rule(narrow, '.te-more-btn')).toContain('grid-area: 2 / 5');
  });
  it('the chips take their own line, and no line when there are none', () => {
    expect(rule(narrow, '.te-tags {')).toContain('grid-area: 3 / 1 / 4 / -1');
    expect(rule(narrow, '.te-tags:empty')).toContain('display: none');
  });
  it('every test id of the row is still in the markup', () => {
    const row = read('pages/trip-edit/views/activityRow.ts');
    for (const role of ['grip', 'num', 'name', 'time', 'tags', 'toggle', 'up', 'down', 'move-day', 'delete', 'more', 'by']) expect(row).toContain(`[ROLE]: '${role}'`);
  });
});
