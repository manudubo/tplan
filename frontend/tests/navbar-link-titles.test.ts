// City links sit in a horizontally scrolling row and can be cut off: each carries a title (tooltip)
// with its full text, and the title is escaped because city names are user input.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  initKeycloak: vi.fn(() => Promise.resolve(false)),
  initKeycloakForNav: vi.fn(() => Promise.resolve(false)),
  isAuthenticated: vi.fn(() => false),
  getUserInfo: vi.fn(() => null),
  login: vi.fn(),
  logout: vi.fn(),
  HOME_HREF: 'index.html?home',
  onAuthStatusChange: vi.fn(() => () => {}),
}));

describe('travel-nav link titles', () => {
  async function mount(): Promise<ShadowRoot> {
    await import('@/components/Navbar');
    const nav = document.createElement('travel-nav') as HTMLElement & {
      setDestinations(d: Array<{ id: number; label: string; tripId: number; index: number }>): void;
    };
    document.body.prepend(nav);
    nav.setDestinations([
      { id: 1, label: 'Tokyo', tripId: 7, index: 0 },
      { id: 2, label: 'Kyoto "old" & <b>Nara</b>', tripId: 7, index: 1 },
    ]);
    return nav.shadowRoot!;
  }

  it('every nav link has a title equal to its visible text', async () => {
    const root = await mount();
    const links = [...root.querySelectorAll<HTMLAnchorElement>('ul.top-nav a.nav-link')];
    expect(links).toHaveLength(3);
    for (const a of links) expect(a.title).toBe(a.textContent);
    expect(links[0]!.title).toBe('My Trips');
  });

  it('a label with markup or quotes is kept whole in the title, without breaking the attribute', async () => {
    const root = await mount();
    const link = root.querySelectorAll<HTMLAnchorElement>('ul.top-nav a.nav-link')[2]!;
    expect(link.title).toBe('Kyoto "old" & <b>Nara</b>');
    expect(link.getAttributeNames().sort()).toEqual(['class', 'href', 'title']);
  });

  it('My Trips keeps its words for screen readers beside the phone icon, and the icon is decorative', async () => {
    const root = await mount();
    const link = root.querySelector<HTMLAnchorElement>('ul.top-nav a.nav-link')!;
    expect(link.querySelector('svg.nav-link-icon')?.getAttribute('aria-hidden')).toBe('true');
    expect(link.querySelector('.nav-link-text')?.textContent).toBe('My Trips');
  });

  it('has a slot for the search field, so the nav stays one row', async () => {
    const root = await mount();
    expect(root.querySelector('slot[name="search"]')).not.toBeNull();
  });

  it('on the trip page the cities are not listed again (the page has its own city tabs)', async () => {
    window.history.pushState({}, '', '/tplan/trip.html?tripId=7');
    try {
      const root = await mount();
      const links = [...root.querySelectorAll<HTMLAnchorElement>('ul.top-nav a.nav-link')];
      expect(links.map((a) => a.title)).toEqual(['My Trips']);
    } finally {
      window.history.pushState({}, '', '/');
    }
  });
});
