// Command palette launcher: the shortcut, the Commands button and where they are turned on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Launcher = typeof import('@/modules/commandPalette/launcher');

async function load(pathname: string): Promise<Launcher> {
  vi.resetModules();
  window.history.replaceState({}, '', pathname);
  return import('@/modules/commandPalette/launcher');
}

/** A stand-in for <travel-nav>: an open shadow root with the account area the button goes into. */
function fakeNav(): HTMLElement {
  const nav = document.createElement('travel-nav');
  nav.attachShadow({ mode: 'open' }).innerHTML = '<div class="nav-auth"><a class="nav-auth-user">Ana</a></div>';
  document.body.append(nav);
  return nav;
}

const press = (init: KeyboardEventInit): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  document.body.dispatchEvent(e);
  return e;
};

describe('mountCommandPalette', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('does nothing on the landing and the demo pages: the search shortcut stays as it was', async () => {
    const { mountCommandPalette } = await load('/index.html');
    const nav = fakeNav();
    const search = vi.fn();
    document.addEventListener('keydown', search);
    mountCommandPalette();
    const e = press({ key: 'k', ctrlKey: true });
    document.removeEventListener('keydown', search);
    expect(nav.shadowRoot!.querySelector('.palette-trigger')).toBeNull();
    expect(e.defaultPrevented).toBe(false);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('on an account page it adds a labelled Commands button before the account area, once', async () => {
    const { mountCommandPalette } = await load('/dashboard.html');
    const nav = fakeNav();
    mountCommandPalette();
    mountCommandPalette();
    const buttons = nav.shadowRoot!.querySelectorAll<HTMLButtonElement>('.palette-trigger');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toBe('Commands');
    expect(buttons[0]!.type).toBe('button');
    expect(buttons[0]!.getAttribute('aria-keyshortcuts')).toBe('Control+K Meta+K');
    expect(buttons[0]!.nextElementSibling?.className).toBe('nav-auth-user');
  });

  it('puts the button back when the bar renders again', async () => {
    const { mountCommandPalette } = await load('/trip.html');
    const nav = fakeNav();
    mountCommandPalette();
    nav.shadowRoot!.innerHTML = '<div class="nav-auth"></div>';
    nav.dispatchEvent(new Event('nav-render', { bubbles: true }));
    expect(nav.shadowRoot!.querySelectorAll('.palette-trigger')).toHaveLength(1);
  });

  it('takes Ctrl/Cmd+K before the search bar sees it, and ignores other chords', async () => {
    const { mountCommandPalette } = await load('/profile.html');
    mountCommandPalette();
    const search = vi.fn();
    document.addEventListener('keydown', search);
    const ctrl = press({ key: 'k', ctrlKey: true });
    const meta = press({ key: 'K', metaKey: true });
    const plain = press({ key: 'k' });
    const shifted = press({ key: 'K', ctrlKey: true, shiftKey: true });
    document.removeEventListener('keydown', search);
    expect(ctrl.defaultPrevented).toBe(true);
    expect(meta.defaultPrevented).toBe(true);
    expect(plain.defaultPrevented).toBe(false);
    expect(shifted.defaultPrevented).toBe(false);
    expect(search).toHaveBeenCalledTimes(2); // the plain k and the shifted chord reach the page
  });

  it('closes an open palette on the shortcut instead of opening another', async () => {
    const { mountCommandPalette } = await load('/dashboard.html');
    mountCommandPalette();
    document.body.innerHTML = '<div class="jp-palette-panel"><button class="jp-sheet__close"></button></div>';
    const closed = vi.fn();
    document.querySelector('.jp-sheet__close')!.addEventListener('click', closed);
    const e = press({ key: 'k', ctrlKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('does not open a second palette on top of another dialog', async () => {
    const { openCommandPalette } = await load('/dashboard.html');
    document.body.innerHTML = '<dialog class="jp-sheet" open><div class="jp-sheet__panel"></div></dialog>';
    await expect(openCommandPalette()).resolves.toBeUndefined();
    expect(document.querySelector('.jp-palette')).toBeNull();
  });
});
