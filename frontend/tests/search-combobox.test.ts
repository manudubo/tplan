// Audit DS-03: the global search follows the WAI-ARIA "combobox with listbox popup" pattern. The focus stays in the
// field; the field says whether the list is open (aria-expanded), which list it drives (aria-controls) and which
// option is active (aria-activedescendant); the list holds only options and named groups, and the active option is
// aria-selected and painted so it is seen in both themes, not only by colour.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SEARCH_PANEL_CSS } from '@/components/searchPanelStyles';

type Bar = HTMLElement & { activate(): Promise<void> };
let bar: Bar;

const root = (): ShadowRoot => bar.shadowRoot!;
const input = (): HTMLInputElement => root().querySelector<HTMLInputElement>('.search-input')!;
const listbox = (): HTMLElement => root().querySelector<HTMLElement>('[role="listbox"]')!;
const options = (): HTMLElement[] => [...root().querySelectorAll<HTMLElement>('[role="option"]')];
const key = (k: string): KeyboardEvent => {
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  input().dispatchEvent(ev);
  return ev;
};
const active = (): HTMLElement | null => {
  const id = input().getAttribute('aria-activedescendant');
  return id ? root().getElementById(id) : null;
};

async function mount(page = 'kyoto.html'): Promise<void> {
  window.history.pushState({}, '', `/PruebaMapJapan/${page}`);
  await import('@/components/SearchBar');
  bar = document.createElement('search-bar') as Bar;
  document.body.appendChild(bar);
}
async function wake(): Promise<void> {
  input().dispatchEvent(new Event('focus'));
  await bar.activate();
}
async function typeQuery(text: string): Promise<void> {
  input().value = text;
  input().dispatchEvent(new Event('input', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(200); // past the debounce
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn(); // jsdom has no layout
});
afterEach(() => {
  bar?.remove();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('search combobox: roles and states', () => {
  it('the field is a combobox wired to the listbox from the first paint, closed', async () => {
    await mount();
    const field = input();
    expect(field.getAttribute('role')).toBe('combobox');
    expect(field.getAttribute('aria-expanded')).toBe('false');
    expect(field.getAttribute('aria-autocomplete')).toBe('list');
    expect(field.hasAttribute('aria-activedescendant')).toBe(false);
    const controlled = root().getElementById(field.getAttribute('aria-controls')!);
    expect(controlled).toBe(listbox());
    expect(controlled!.getAttribute('aria-label')).toBeTruthy();
  });

  it('aria-expanded follows the list: true when it opens, false when Escape closes it', async () => {
    await mount();
    await wake();
    expect(root().querySelector('.search-dropdown')!.classList.contains('open')).toBe(true);
    expect(input().getAttribute('aria-expanded')).toBe('true');
    key('ArrowDown');
    const esc = key('Escape');
    expect(esc.defaultPrevented).toBe(true);
    expect(root().querySelector('.search-dropdown')!.classList.contains('open')).toBe(false);
    expect(input().getAttribute('aria-expanded')).toBe('false');
    expect(input().hasAttribute('aria-activedescendant')).toBe(false);
  });

  it('the listbox holds only options and named groups; scope bar and hints are outside it', async () => {
    await mount();
    await wake();
    vi.useFakeTimers();
    await typeQuery('kyo');
    const lb = listbox();
    expect(options().length).toBeGreaterThan(1);
    // Every owned element is an option or a group (presentational wrappers are transparent).
    const owned = [...lb.querySelectorAll('*')].filter((el) => el.hasAttribute('role') && el.getAttribute('role') !== 'presentation');
    for (const el of owned) expect(['option', 'group'], el.outerHTML.slice(0, 80)).toContain(el.getAttribute('role'));
    expect(lb.querySelector('button, input, a:not([role="option"])')).toBeNull();
    expect(lb.contains(root().querySelector('.scope-bar'))).toBe(false);
    expect(lb.contains(root().querySelector('.keyboard-hint'))).toBe(false);
    // Options have unique ids, so aria-activedescendant can point at them.
    const ids = options().map((o) => o.id);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(options().every((o) => o.getAttribute('aria-selected') === 'false')).toBe(true);
  });

  it('a section header names its group (role="group" labelled by the visible header)', async () => {
    await mount();
    await wake(); // suggestions: the "Cities" group
    const group = listbox().querySelector<HTMLElement>('[role="group"]')!;
    expect(group).not.toBeNull();
    const label = root().getElementById(group.getAttribute('aria-labelledby')!);
    expect(label?.textContent).toBe('Cities');
    expect(group.contains(label)).toBe(true);
    expect(group.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
  });
});

describe('search combobox: keyboard', () => {
  it('arrows move aria-activedescendant and aria-selected; the focus stays in the field', async () => {
    await mount();
    await wake();
    vi.useFakeTimers();
    await typeQuery('kyo');
    input().focus();
    const opts = options();

    expect(key('ArrowDown').defaultPrevented).toBe(true);
    expect(active()).toBe(opts[0]);
    expect(opts[0]!.getAttribute('aria-selected')).toBe('true');
    expect(root().activeElement).toBe(input());

    key('ArrowDown');
    expect(active()).toBe(opts[1]);
    expect(opts.filter((o) => o.getAttribute('aria-selected') === 'true')).toEqual([opts[1]]);

    key('ArrowUp');
    expect(active()).toBe(opts[0]);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('Up from the field goes to the last option; Down stops at the last one', async () => {
    await mount();
    await wake();
    vi.useFakeTimers();
    await typeQuery('kyo');
    const opts = options();
    key('ArrowUp');
    expect(active()).toBe(opts[opts.length - 1]);
    key('ArrowDown');
    expect(active()).toBe(opts[opts.length - 1]);
  });

  it('Enter opens the active option', async () => {
    await mount();
    await wake();
    vi.useFakeTimers();
    await typeQuery('kyo');
    const open = vi.fn();
    (bar as unknown as { panel: Record<string, unknown> }).panel['handleResultClick'] = open;
    key('ArrowDown');
    key('ArrowDown');
    expect(key('Enter').defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]![0].url).toBe(options()[1]!.getAttribute('href'));
  });

  it('Down on a closed field opens the list without moving the focus', async () => {
    await mount();
    await wake();
    key('Escape');
    expect(input().getAttribute('aria-expanded')).toBe('false');
    expect(key('ArrowDown').defaultPrevented).toBe(true);
    expect(input().getAttribute('aria-expanded')).toBe('true');
  });

  it('new results drop the active option', async () => {
    await mount();
    await wake();
    vi.useFakeTimers();
    await typeQuery('kyo');
    key('ArrowDown');
    expect(active()).not.toBeNull();
    await typeQuery('osaka');
    expect(input().hasAttribute('aria-activedescendant')).toBe(false);
    expect(options().every((o) => o.getAttribute('aria-selected') === 'false')).toBe(true);
  });
});

describe('search combobox: the active option is visible in both themes', () => {
  const core = readFileSync(resolve(__dirname, '../src/styles/core.css'), 'utf8');
  const vars = (sel: RegExp): Record<string, string> => {
    const m = sel.exec(core)!;
    const start = core.indexOf('{', m.index) + 1;
    return Object.fromEntries(
      [...core.slice(start, core.indexOf('\n}', start)).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((d) => [d[1]!, d[2]!.trim()]),
    );
  };
  const light = vars(/^:root\s*\{/m);
  const themes = { light, dark: { ...light, ...vars(/^\[data-theme="dark"\]\s*\{/m) } };
  const hex = (v: string): number[] => [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16));
  const lum = (c: number[]): number => {
    const f = (x: number): number => (x / 255 <= 0.03928 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
  };

  it('is painted from aria-selected with a tint and an edge bar, not with --jp-surface-subtle', () => {
    const rule = /\.search-result\[aria-selected="true"\]\s*\{([^}]*)\}/.exec(SEARCH_PANEL_CSS)?.[1] ?? '';
    expect(rule).toMatch(/background:\s*var\(--jp-accent-subtle\)/);
    expect(rule).toMatch(/box-shadow:\s*inset\s+3px\s+0\s+0\s+var\(--jp-accent\)/);
    expect(SEARCH_PANEL_CSS).not.toMatch(/\.search-result\.selected/);
  });

  it.each(Object.entries(themes))('the edge bar (--jp-accent) is >= 3:1 on the panel surface (%s)', (_n, t) => {
    const a = lum(hex(t['--jp-accent']!));
    const s = lum(hex(t['--jp-surface']!));
    expect((Math.max(a, s) + 0.05) / (Math.min(a, s) + 0.05)).toBeGreaterThanOrEqual(3);
  });
});
