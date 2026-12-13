// Navigation bar, search bar, theme button and the shared skip link / footer in Spanish (I18N-01 step 4).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const kc = vi.hoisted(() => ({ status: 'anonymous' as string }));
vi.mock('@/auth/keycloak', () => ({
  initKeycloak: vi.fn(() => Promise.resolve(false)),
  initKeycloakForNav: vi.fn(() => Promise.resolve(false)),
  isAuthenticated: vi.fn(() => false),
  getUserInfo: vi.fn(() => null),
  login: vi.fn(),
  logout: vi.fn(),
  retryAuth: vi.fn(),
  getAuthStatus: () => kc.status,
  HOME_HREF: 'index.html?home',
  onAuthStatusChange: vi.fn(() => () => {}),
}));
vi.mock('@/api/client', () => ({ getMyTrips: vi.fn(), getTrip: vi.fn() }));

import '@/components/Navbar';
import '@/components/SearchBar';
import { applyI18n, initI18n } from '@/i18n';
import { setLocale } from '@/i18n/locale';
import { updateThemeButton } from '@/modules/theme';
import { buildTripEntries } from '@/modules/tripEntries';

const text = (el: Element | null | undefined): string => (el?.textContent ?? '').trim();

beforeEach(() => {
  setLocale('es');
  window.history.pushState({}, '', '/tplan/dashboard.html');
});
afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.lang = 'en';
});

describe('travel-nav in Spanish', () => {
  it('speaks Spanish, declares its own language, and the links keep their title', () => {
    const nav = document.createElement('travel-nav');
    document.body.prepend(nav);
    const root = nav.shadowRoot!;
    expect(nav.lang).toBe('es');
    expect(root.querySelector('nav')?.getAttribute('aria-label')).toBe('Navegación principal');
    expect(text(root.querySelector('.nav-brand .brand-name'))).toBe('TPlan');
    expect(root.querySelector('.nav-brand')?.getAttribute('aria-label')).toBe('TPlan, ir al inicio');
    expect(text(root.querySelector('.nav-auth-login'))).toBe('Iniciar sesión');
    expect(text(root.querySelector('.nav-auth-signup'))).toBe('Crear cuenta');
    expect(text(root.querySelector('.nav-auth-logout'))).toBe('Cerrar sesión');
    const link = root.querySelector<HTMLAnchorElement>('a.nav-link')!;
    expect(text(link)).toBe('Mis viajes');
    expect(link.title).toBe('Mis viajes');
    expect(root.querySelector('.theme-toggle')?.getAttribute('aria-label')).toBe('Cambiar de tema');
  });

  it('the theme button says the other theme, in Spanish', () => {
    const nav = document.createElement('travel-nav');
    document.body.prepend(nav);
    updateThemeButton('light');
    const btn = nav.shadowRoot!.querySelector('.theme-toggle')!;
    expect(text(btn)).toBe('Oscuro');
    expect(btn.getAttribute('aria-label')).toBe('Cambiar al modo oscuro');
    updateThemeButton('dark');
    expect(text(btn)).toBe('Claro');
    expect(btn.getAttribute('aria-label')).toBe('Cambiar al modo claro');
  });
});

describe('search-bar in Spanish', () => {
  it('placeholder, labels, chip and states', () => {
    const bar = document.createElement('search-bar');
    document.body.appendChild(bar);
    const root = bar.shadowRoot!;
    expect(bar.lang).toBe('es');
    const input = root.querySelector<HTMLInputElement>('.search-input')!;
    expect(input.getAttribute('placeholder')).toMatch(/^Buscá en /);
    expect(input.getAttribute('aria-label')).toMatch(/^Buscá en /);
    expect(root.querySelector('.clear-btn')?.getAttribute('aria-label')).toBe('Borrar la búsqueda');
    expect(root.querySelector('.search-dropdown')?.getAttribute('aria-label')).toBe('Resultados de la búsqueda');
  });
});

describe('search entries in Spanish', () => {
  it('hotel subtitle and the city count', () => {
    const entries = buildTripEntries(
      {
        id: '5', user_id: 'u', name: 'Japón', description: null, start_date: null, end_date: null, cover_image_url: null,
        is_public: false, public_slug: null,
        destinations: [{
          id: 'd1', trip_id: '5', city_name: 'Kioto', country: 'Japan', start_date: null, end_date: null, lat: 1, lng: 2,
          zoom_level: 10, order_index: 0, days: [],
          hotel: { id: 1, name: 'Ryokan', lat: 1, lng: 2 },
        }],
      } as never,
    );
    const subtitles = entries.map((e) => e.subtitle);
    expect(subtitles.some((s) => s.includes('1 ciudad'))).toBe(true);
    expect(subtitles.some((s) => s.startsWith('Hotel en Kioto'))).toBe(true);
  });
});

describe('shared skip link and footer on a page that is not translated as a whole', () => {
  it('are Spanish and carry their own lang, while <html lang> stays en', () => {
    document.documentElement.lang = 'en';
    document.body.innerHTML =
      '<a class="skip-link" data-i18n="common.skipToMain">Skip to main content</a><footer><a data-i18n="common.privacy">Privacy</a></footer>';
    initI18n({ htmlLang: false });
    expect(document.documentElement.lang).toBe('en');
    const skip = document.querySelector<HTMLElement>('.skip-link')!;
    expect(text(skip)).toBe('Saltar al contenido principal');
    expect(skip.lang).toBe('es');
    expect(text(document.querySelector('footer a'))).toBe('Privacidad');
  });

  it('a fully translated page sets <html lang> and needs no per-element lang', () => {
    document.body.innerHTML = '<a data-i18n="common.privacy">Privacy</a>';
    initI18n();
    expect(document.documentElement.lang).toBe('es');
    expect(document.querySelector<HTMLElement>('a')!.lang).toBe('');
  });

  it('in English nothing gets a lang attribute', () => {
    setLocale('en');
    document.body.innerHTML = '<a data-i18n="common.privacy">Privacy</a>';
    applyI18n(document);
    expect(document.querySelector<HTMLElement>('a')!.lang).toBe('');
  });
});
