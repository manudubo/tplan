// <bottom-nav>: destinations with visible words, aria-current + weight + bar for the active one,
// the search shortcut, and the --jp-bottomnav-h contract (shown only on phones, not in short landscape).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { login } from '@/auth/keycloak';

// The session the mocked auth module reports; the fourth slot follows it (Account with one, Sign in without).
const session = vi.hoisted(() => ({ signedIn: true, target: 'http://localhost/dashboard.html' as string | undefined }));

vi.mock('@/auth/keycloak', () => ({
  initKeycloak: vi.fn(() => Promise.resolve(false)),
  initKeycloakForNav: vi.fn(() => Promise.resolve(false)),
  isAuthenticated: vi.fn(() => session.signedIn),
  getUserInfo: vi.fn(() => null),
  login: vi.fn(),
  logout: vi.fn(),
  signInReturnTarget: vi.fn(() => session.target),
  HOME_HREF: 'index.html?home',
  getAuthStatus: vi.fn(() => 'anonymous'),
  onAuthStatusChange: vi.fn(() => () => {}),
}));

type Listener = () => void;

function stubMedia(state: { phone: boolean; shortLandscape: boolean }): () => void {
  const listeners: Listener[] = [];
  window.matchMedia = ((q: string) => ({
    get matches() {
      return q.includes('max-height') ? state.shortLandscape : state.phone;
    },
    media: q,
    addEventListener: (_: string, fn: Listener) => listeners.push(fn),
    removeEventListener: (_: string, fn: Listener) => listeners.splice(listeners.indexOf(fn), 1),
  })) as unknown as typeof window.matchMedia;
  return () => listeners.slice().forEach((fn) => fn());
}

async function mount(path = '/tplan/dashboard.html'): Promise<HTMLElement> {
  window.history.replaceState({}, '', path);
  await import('@/components/BottomNav');
  const el = document.createElement('bottom-nav');
  document.body.append(el);
  return el;
}

const items = (el: HTMLElement): HTMLElement[] => [...el.shadowRoot!.querySelectorAll<HTMLElement>('.item')];
const read = (): string => document.documentElement.style.getPropertyValue('--jp-bottomnav-h');

describe('bottom-nav', () => {
  beforeEach(() => {
    session.signedIn = true;
    document.body.innerHTML = '';
    document.documentElement.style.removeProperty('--jp-bottomnav-h');
  });
  afterEach(() => vi.restoreAllMocks());

  it('has four destinations, each with visible text and a decorative icon', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    const el = await mount();
    const all = items(el);
    expect(all.map((i) => i.textContent?.trim())).toEqual(['Home', 'My Trips', 'Search', 'Account']);
    for (const i of all) expect(i.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(el.shadowRoot!.querySelector('nav')?.getAttribute('aria-label')).toBe('Quick navigation');
  });

  it('marks the current page with aria-current, plus a bar and bold weight in CSS', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    const el = await mount('/tplan/dashboard.html');
    const current = items(el).filter((i) => i.getAttribute('aria-current') === 'page');
    expect(current).toHaveLength(1);
    expect(current[0]!.textContent).toContain('My Trips');
    expect(current[0]!.classList.contains('is-active')).toBe(true);
    const css = el.shadowRoot!.querySelector('style')!.textContent!;
    expect(css).toMatch(/\.item\.is-active::before[^}]*height: 3px/);
    expect(css).toMatch(/\.item\.is-active \{[^}]*font-weight: 700/);
  });

  it('has no active destination on a page that is none of them', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    const el = await mount('/tplan/tokyo.html');
    expect(el.shadowRoot!.querySelector('[aria-current]')).toBeNull();
  });

  it('is square, reserves the safe area and has 48x56 targets', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    const el = await mount();
    const css = el.shadowRoot!.querySelector('style')!.textContent!;
    expect(css).not.toMatch(/border-radius:\s*[1-9]/);
    expect(css).toContain('env(safe-area-inset-bottom');
    expect(css).toContain('min-width: 48px');
    expect(css).toContain('min-height: 56px');
  });

  it('publishes its height only while visible (phone), 0px otherwise', async () => {
    const state = { phone: true, shortLandscape: false };
    const fire = stubMedia(state);
    const el = await mount();
    expect(el.hasAttribute('data-visible')).toBe(true);
    expect(read()).toContain('56px');
    expect(read()).toContain('safe-area-inset-bottom');

    state.shortLandscape = true;
    fire();
    expect(el.hasAttribute('data-visible')).toBe(false);
    expect(read()).toBe('0px');

    state.shortLandscape = false;
    state.phone = false;
    fire();
    expect(read()).toBe('0px');

    state.phone = true;
    fire();
    expect(read()).toContain('56px');
    el.remove();
    expect(read()).toBe('0px');
  });

  it('the search shortcut opens the page search bar (which reveals the field hidden in the header, wakes it and focuses it)', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    const bar = document.createElement('search-bar') as HTMLElement & { open: ReturnType<typeof vi.fn> };
    bar.open = vi.fn(() => Promise.resolve());
    document.body.append(bar);
    const el = await mount();
    el.shadowRoot!.querySelector<HTMLButtonElement>('.search-btn')!.click();
    expect(bar.open).toHaveBeenCalledTimes(1);
  });

  it('steps aside while the on-screen keyboard is open (--jp-kb > 0) and comes back', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    const el = await mount();
    expect(el.hasAttribute('data-visible')).toBe(true);
    document.documentElement.style.setProperty('--jp-kb', '300px');
    await vi.waitFor(() => expect(el.hasAttribute('data-visible')).toBe(false));
    expect(read()).toBe('0px');
    document.documentElement.style.setProperty('--jp-kb', '0px');
    await vi.waitFor(() => expect(el.hasAttribute('data-visible')).toBe(true));
    expect(read()).toContain('56px');
    document.documentElement.style.removeProperty('--jp-kb');
  });

  it('Search works on a page that does not load the search field up front (the editor): it loads it on demand', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    const bar = document.createElement('search-bar'); // declared in the HTML; no code behind it yet
    document.body.append(bar);
    expect((bar as unknown as { open?: unknown }).open).toBeUndefined();
    const el = await mount();
    el.shadowRoot!.querySelector<HTMLButtonElement>('.search-btn')!.click();
    await vi.waitFor(() => expect(typeof (bar as unknown as { open?: unknown }).open).toBe('function'));
    await vi.waitFor(() => expect(bar.shadowRoot?.querySelector('.search-input')).not.toBeNull());
    // Hidden on phones until opened: opening must have revealed it and given it the focus.
    await vi.waitFor(() => expect(bar.shadowRoot?.querySelector('.search-container')?.classList.contains('expanded')).toBe(true));
  });

  it('is mounted by the top bar, once', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    await import('@/components/Navbar');
    document.body.append(document.createElement('travel-nav'), document.createElement('travel-nav'));
    expect(document.querySelectorAll('bottom-nav')).toHaveLength(1);
  });

  it('the fourth slot is Account with a session and Sign in (a button, same slot) without one', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    session.signedIn = false;
    const el = await mount();
    await vi.waitFor(() => expect(items(el).map((i) => i.textContent?.trim())).toEqual(['Home', 'My Trips', 'Search', 'Sign in']));
    const fourth = items(el)[3]!;
    expect(fourth.tagName).toBe('BUTTON');
    expect(fourth.hasAttribute('aria-current')).toBe(false);
    expect(fourth.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    fourth.click();
    expect(login).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(login).mock.calls[0]![0])).toMatch(/dashboard\.html$/);
  });

  it('Sign in goes where signInReturnTarget says: this very page (no target) once a session has ended', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    session.signedIn = false;
    session.target = undefined;
    try {
      const el = await mount();
      await vi.waitFor(() => expect(items(el)[3]!.textContent?.trim()).toBe('Sign in'));
      vi.mocked(login).mockClear();
      items(el)[3]!.click();
      expect(login).toHaveBeenCalledWith(undefined);
    } finally {
      session.target = 'http://localhost/dashboard.html';
    }
  });

  it('the top bar repeats nothing the bottom bar offers, exactly where it shows (CSS only; the DOM keeps the controls)', async () => {
    stubMedia({ phone: true, shortLandscape: false });
    await import('@/components/Navbar');
    const nav = document.createElement('travel-nav');
    document.body.append(nav);
    const root = nav.shadowRoot!;
    // The Home link and its plain-text twin are both in the DOM; CSS shows one of them.
    expect(root.querySelector('a.nav-brand')).not.toBeNull();
    expect(root.querySelector('.nav-brand-text')?.textContent).toBe('TPlan');
    expect(root.querySelector('.nav-brand-text')?.closest('a')).toBeNull();
    expect(root.querySelector('li.nav-dup a.nav-link')).not.toBeNull();
    const css = root.querySelector('style')!.textContent!;
    // Same condition as <bottom-nav>: up to 640px and not a short landscape.
    const phone = css.match(/@media \(max-width: 640px\) and \(min-height: 501px\), \(max-width: 640px\) and \(orientation: portrait\) \{([^@]*)\n        \}/);
    expect(phone, 'the phone block uses the bottom bar condition').not.toBeNull();
    const block = phone![1]!;
    expect(block).toMatch(/\.nav-inner \.nav-dup \{ display: none; \}/);
    expect(block).toMatch(/\.nav-inner \.nav-brand,\s*\.nav-inner \.nav-auth,\s*\.nav-inner \.theme-toggle \{ display: none; \}/);
    expect(block).toMatch(/\.nav-inner \.nav-brand-text \{\s*display: inline-flex;/);
    expect(block).toMatch(/height: 43px/);
    // Outside that block the plain-text brand stays hidden (wide screens and a short landscape keep the Home link).
    expect(css).toMatch(/\.nav-brand-text \{\s*display: none;/);
  });

  it('the search field hides in the header exactly where the bottom bar shows (same condition)', async () => {
    const { SEARCH_BAR_CSS } = await import('@/components/searchBarStyles');
    const m = SEARCH_BAR_CSS.match(/@media \(max-width: 640px\) and \(min-height: 501px\), \(max-width: 640px\) and \(orientation: portrait\) \{([^@]*?)\n\}/);
    expect(m, 'search-bar uses the bottom bar condition').not.toBeNull();
    expect(m![1]).toMatch(/:host \{\s*display: contents;/);
    expect(m![1]).toMatch(/\.search-container:not\(\.expanded\) \{\s*display: none;/);
  });
});
