// Command palette: the dialog, the combobox wiring and the keyboard (jsdom, <dialog> shimmed like sheet.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPalette } from '@/modules/commandPalette/palette';
import { deepActiveElement, getTripPaletteContext, paletteEnabled, setTripPaletteContext } from '@/modules/commandPalette/launcher';
import type { PaletteEnv } from '@/modules/commandPalette/commands';
import { __resetLocaleForTests } from '@/i18n/locale';

type Proto = { showModal?: () => void; close?: () => void };
const proto = (): Proto => HTMLDialogElement.prototype as unknown as Proto;

function env(calls: string[]): PaletteEnv {
  return {
    goTo: (f) => calls.push(`go:${f}`),
    newTrip: () => calls.push('new'),
    themePreference: () => 'system',
    setTheme: (p) => calls.push(`theme:${p}`),
    locale: () => 'en',
    languagesAvailable: true,
    setLocale: (l) => calls.push(`locale:${l}`),
    trip: () => null,
    search: (q) => calls.push(`search:${q}`),
  };
}

const input = (): HTMLInputElement => document.querySelector<HTMLInputElement>('.jp-palette__input')!;
const options = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const key = (el: Element, k: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e;
};
function type(text: string): void {
  input().value = text;
  input().dispatchEvent(new Event('input', { bubbles: true }));
}

describe('openPalette', () => {
  let calls: string[];
  let opener: HTMLButtonElement;
  beforeEach(() => {
    proto().showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    proto().close = function (this: HTMLDialogElement) {
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    };
    Element.prototype.scrollIntoView = vi.fn();
    document.body.innerHTML = '<button id="opener">Open</button>';
    opener = document.getElementById('opener') as HTMLButtonElement;
    opener.focus();
    calls = [];
  });
  afterEach(() => {
    document.querySelector('.jp-sheet')?.querySelector<HTMLButtonElement>('.jp-sheet__close')?.click();
    document.body.innerHTML = '';
    __resetLocaleForTests();
  });

  it('opens a named modal dialog with the ARIA combobox and listbox wiring', () => {
    openPalette(opener, env(calls));
    const panel = document.querySelector('.jp-sheet__panel')!;
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(panel.getAttribute('aria-labelledby')!)?.textContent).toBe('Command palette');
    expect(document.activeElement).toBe(input());
    expect(input().getAttribute('role')).toBe('combobox');
    expect(input().getAttribute('aria-expanded')).toBe('true');
    expect(input().getAttribute('aria-autocomplete')).toBe('list');
    const list = document.getElementById(input().getAttribute('aria-controls')!)!;
    expect(list.getAttribute('role')).toBe('listbox');
    expect(options().length).toBeGreaterThan(5);
    expect(input().getAttribute('aria-activedescendant')).toBe(options()[0]!.id);
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    expect(options().filter((o) => o.getAttribute('aria-selected') === 'true')).toHaveLength(1);
    expect(document.querySelector('[role="status"]')?.textContent).toMatch(/commands available/);
  });

  it('filters while typing and keeps the first match highlighted', () => {
    openPalette(opener, env(calls));
    type('dark');
    expect(options().map((o) => o.textContent)).toEqual(['Theme: Dark']);
    expect(input().getAttribute('aria-activedescendant')).toBe(options()[0]!.id);
  });

  it('moves with Down and Up (wrapping) and runs the highlighted command on Enter, then restores focus', () => {
    openPalette(opener, env(calls));
    key(input(), 'ArrowDown');
    expect(input().getAttribute('aria-activedescendant')).toBe(options()[1]!.id);
    key(input(), 'ArrowUp');
    key(input(), 'ArrowUp');
    expect(input().getAttribute('aria-activedescendant')).toBe(options().at(-1)!.id);
    key(input(), 'ArrowDown');
    key(input(), 'ArrowDown'); // second row: New trip
    const e = key(input(), 'Enter');
    expect(e.defaultPrevented).toBe(true);
    expect(calls).toEqual(['new']);
    expect(document.querySelector('.jp-sheet')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('runs a row on click (touch) and closes', () => {
    openPalette(opener, env(calls));
    type('profile');
    options()[0]!.click();
    expect(calls).toEqual(['go:profile.html']);
    expect(document.querySelector('.jp-sheet')).toBeNull();
  });

  it('falls back to searching the query when nothing matches, and hands it over on Enter', () => {
    openPalette(opener, env(calls));
    type('ramen near me');
    expect(options().map((o) => o.textContent)).toEqual(['Search places and notes for "ramen near me"']);
    key(input(), 'Enter');
    expect(calls).toEqual(['search:ramen near me']);
  });

  it('treats a blank query as the full list', () => {
    openPalette(opener, env(calls));
    type('   ');
    expect(options().length).toBeGreaterThan(0); // blank query is the full list, not an empty one
  });

  it('does not run on Enter during IME composition', () => {
    openPalette(opener, env(calls));
    key(input(), 'Enter', { isComposing: true });
    expect(calls).toEqual([]);
    expect(document.querySelector('.jp-sheet')).not.toBeNull();
  });

  it('closes on Escape and returns the focus to the opener', () => {
    openPalette(opener, env(calls));
    key(document.querySelector('dialog')!, 'Escape');
    expect(document.querySelector('.jp-sheet')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(calls).toEqual([]);
  });

  it('opens once: a second call keeps the one dialog and refocuses its field', () => {
    openPalette(opener, env(calls));
    opener.focus();
    openPalette(opener, env(calls));
    expect(document.querySelectorAll('.jp-palette')).toHaveLength(1);
    expect(document.activeElement).toBe(input());
  });

  it('keeps the pressed row from taking the focus out of the field', () => {
    openPalette(opener, env(calls));
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    options()[0]!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });
});

describe('launcher', () => {
  it('enables the palette on the account pages only', () => {
    for (const p of ['/x/dashboard.html', '/trip.html', '/trip-edit.html', '/profile.html']) expect(paletteEnabled(p)).toBe(true);
    for (const p of ['/', '/x/index.html', '/kyoto.html', '/recover.html', '/privacy.html']) expect(paletteEnabled(p)).toBe(false);
  });

  it('keeps the open trip context in one slot', () => {
    expect(getTripPaletteContext()).toBeNull();
    const ctx = { targets: [], go: () => undefined };
    setTripPaletteContext(ctx);
    expect(getTripPaletteContext()).toBe(ctx);
    setTripPaletteContext(null);
    expect(getTripPaletteContext()).toBeNull();
  });

  it('finds the focused control inside a shadow root', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const b = document.createElement('button');
    shadow.append(b);
    document.body.append(host);
    b.focus();
    expect(deepActiveElement()).toBe(b);
    host.remove();
  });
});
