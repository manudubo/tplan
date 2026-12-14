// The dashboard in Spanish (I18N-01 step 3): the static page, cards, states, today card, validation and
// offline banner. The language is forced through navigator.languages; English stays the default elsewhere.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('@/auth/keycloak', () => ({
  keycloak: { login: vi.fn() },
  loginRedirectUri: vi.fn(() => 'https://app.test/dashboard.html'),
  hasSessionHint: vi.fn(() => false),
  initKeycloak: vi.fn(() => new Promise(() => {})),
  retryAuth: vi.fn(),
  getAuthStatus: vi.fn().mockReturnValue('pending'),
  getAuthUnavailableReason: vi.fn().mockReturnValue(null),
  onAuthStatusChange: vi.fn().mockReturnValue(() => {}),
  getUserInfo: vi.fn().mockReturnValue(null),
  getTokenParsed: vi.fn(),
  getToken: vi.fn(),
  login: vi.fn(),
}));
vi.mock('@/components/Navbar', () => ({}));
vi.mock('@/components/SearchBar', () => ({}));
vi.mock('@/modules/passkeyCampaign', () => ({ checkPasskeyCampaign: vi.fn(), createPrefsStore: vi.fn(), runNewUserOnboarding: vi.fn() }));
vi.mock('@/api/client', () => ({
  getMe: vi.fn(),
  getMyTrips: vi.fn(),
  createTrip: vi.fn(),
  updateMe: vi.fn(),
  EMAIL_NOT_VERIFIED_EVENT: 'travelmap:email-not-verified',
  ApiError: class ApiError extends Error {},
  apiUrl: (p: string) => `http://localhost/api${p}`,
}));

import { renderTodayWidget } from '@/pages/dashboard';
import { renderEmptyState, renderLoadError, renderTripCard, renderTripGroups } from '@/pages/tripCards';
import { describeOffline } from '@/modules/offlineBanner';
import { describeCounts, groupTrips, summarizeTrip } from '@/modules/tripView';
import { validateTripForm, mapServerIssues } from '@/pages/trip-edit/model';
import { tripDeletedMessage } from '@/modules/tripDeletedNotice';
import { __CATALOGS_FOR_TESTS as CATALOGS, initI18n } from '@/i18n';
import { setLocale } from '@/i18n/locale';
import type { ApiTrip } from '@/types';

const NOW = new Date(2027, 2, 3, 12); // 3 Mar 2027

function trip(over: Partial<ApiTrip> = {}, cities: string[] = []): ApiTrip {
  return {
    id: '5', user_id: 'u', name: 'Japón', description: null, start_date: '2027-03-01', end_date: '2027-03-08',
    cover_image_url: null, is_public: false, public_slug: null,
    destinations: cities.map((c, i) => ({
      id: `d${i}`, trip_id: '5', city_name: c, country: 'Japan', start_date: null, end_date: null,
      lat: 1, lng: 2, zoom_level: 12, order_index: i, days: [],
    })),
    ...over,
  };
}

const text = (el: Element | null | undefined): string => (el?.textContent ?? '').trim();

beforeEach(() => {
  setLocale('es');
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  document.documentElement.lang = 'en';
});

describe('dashboard.html in Spanish', () => {
  function loadPage(): void {
    const html = readFileSync(resolve(__dirname, '..', 'dashboard.html'), 'utf8');
    document.documentElement.innerHTML = html.slice(html.indexOf('<head>'), html.indexOf('</html>'));
  }

  it('sets <html lang> and fills every marked text and attribute from the Spanish catalog', () => {
    loadPage();
    initI18n();
    expect(document.documentElement.lang).toBe('es');
    expect(document.title).toBe('Mis viajes');
    expect(document.querySelector('meta[name="description"]')?.getAttribute('content')).toBe('Mis viajes – Itinerario de viaje interactivo');
    expect(text(document.getElementById('dashboard-greeting'))).toBe('Mis viajes');
    expect(text(document.getElementById('new-trip-btn'))).toBe('Nuevo viaje');
    expect(text(document.getElementById('auth-login-prompt-btn'))).toBe('Iniciar sesión');
    expect(text(document.getElementById('auth-signup-prompt-btn'))).toBe('Crear cuenta');
    expect(document.getElementById('trip-name')?.getAttribute('placeholder')).toBe('p. ej., Verano en Portugal');
    expect(text(document.querySelector('label[for="trip-start"]'))).toBe('Fecha de inicio');
    expect(text(document.querySelector('.skip-link'))).toBe('Saltar al contenido principal');
    expect(text(document.querySelector('.site-footer a'))).toBe('Privacidad');
    // The icon of the New trip button survives the text swap.
    expect(document.querySelector('#new-trip-btn svg')).not.toBeNull();
  });

  it('every marked element of the page is Spanish (none keeps the English fallback)', () => {
    loadPage();
    initI18n();
    const english = new Set(
      Object.values(CATALOGS.en).filter((v): v is string => typeof v === 'string'),
    );
    const leftovers = [...document.querySelectorAll('[data-i18n]')]
      .map((el) => text(el))
      .filter((shown) => english.has(shown) && !['Privacidad'].includes(shown));
    expect(leftovers).toEqual([]);
  });

  it('stays English with no saved language and an English browser', () => {
    setLocale(null);
    loadPage();
    initI18n();
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe('My Trips');
    expect(text(document.getElementById('new-trip-btn'))).toBe('New Trip');
  });
});

describe('trip cards in Spanish', () => {
  it('a card for a trip in progress: dates, counts, phase and the edit link', () => {
    const card = renderTripCard(trip({ is_public: true }, ['Tokio', 'Kioto']), NOW);
    expect(text(card.querySelector('.trip-card-dates'))).toMatch(/^1 mar 2027 – 8 mar 2027$/);
    expect([...card.querySelectorAll('.trip-card-meta li')].map(text)).toEqual(['2 ciudades', '8 días']);
    expect(text(card.querySelector('.trip-card-badge--phase'))).toBe('Día 3 de 8');
    expect(text(card.querySelector('.trip-card-badge--public'))).toBe('Público');
    expect(text(card.querySelector('.trip-card-edit'))).toBe('Editar');
    expect(card.querySelector('.trip-card-edit')?.getAttribute('aria-label')).toBe('Editar Japón');
    expect(card.querySelector('.trip-card-meta')?.getAttribute('aria-label')).toBe('Resumen del viaje');
    expect(card.querySelector('[role="progressbar"]')?.getAttribute('aria-label')).toBe('Progreso de Japón');
    expect(card.querySelector('[role="progressbar"]')?.getAttribute('aria-valuetext')).toBe('Día 3 de 8');
  });

  it('singular and plural forms', () => {
    const one = trip({ start_date: '2027-03-10', end_date: '2027-03-10' }, ['Tokio']);
    expect(describeCounts(summarizeTrip(one, NOW))).toEqual(['1 ciudad', '1 día', '0 lugares']);
    expect(summarizeTrip(one, NOW).phaseLabel).toBe('En 7 días');
    expect(summarizeTrip(trip({ start_date: '2027-03-04', end_date: '2027-03-05' }), NOW).phaseLabel).toBe('Mañana');
  });

  it('undated, completed and the open-ended ranges', () => {
    expect(summarizeTrip(trip({ start_date: null, end_date: null }), NOW).phaseLabel).toBe('Aún sin fechas');
    expect(text(renderTripCard(trip({ start_date: null, end_date: null }), NOW).querySelector('.trip-card-dates'))).toBe('Fechas sin definir');
    expect(summarizeTrip(trip({ start_date: '2027-01-01', end_date: '2027-01-05' }), NOW).phaseLabel).toBe('Finalizado');
    expect(summarizeTrip(trip({ start_date: '2027-03-20', end_date: null }), NOW).dateRange).toBe('Desde 20 mar 2027');
    expect(summarizeTrip(trip({ start_date: null, end_date: '2027-03-20' }), NOW).dateRange).toBe('Hasta 20 mar 2027');
  });

  it('group titles', () => {
    const groups = groupTrips(
      [
        trip({ id: '1' }),
        trip({ id: '2', start_date: '2027-06-01', end_date: '2027-06-02' }),
        trip({ id: '3', start_date: null, end_date: null }),
        trip({ id: '4', start_date: '2026-01-01', end_date: '2026-01-02' }),
      ],
      NOW,
    );
    expect(groups.map((g) => g.title)).toEqual(['En curso', 'Próximos', 'Sin fechas', 'Viajes pasados']);
    const grid = document.createElement('div');
    renderTripGroups(grid, [trip({ id: '1' }), trip({ id: '3', start_date: null, end_date: null })], NOW);
    expect([...grid.querySelectorAll('h2')].map(text)).toEqual(['En curso', 'Sin fechas']);
  });
});

describe('list states in Spanish', () => {
  it('empty state', () => {
    const grid = document.createElement('div');
    renderEmptyState(grid, () => {});
    expect(text(grid.querySelector('h2'))).toBe('Planificá tu primer viaje');
    expect(text(grid.querySelector('#empty-state-create-btn'))).toBe('Creá tu primer viaje');
    expect(text(grid.querySelector('#empty-state-demo-link'))).toBe('Ver la demo');
  });

  it('load error', () => {
    const grid = document.createElement('div');
    renderLoadError(grid, () => {});
    expect(text(grid.querySelector('h2'))).toBe('No pudimos cargar tus viajes');
    expect(text(grid.querySelector('#trips-retry-btn'))).toBe('Reintentar');
    expect(grid.querySelector('#trips-error')?.getAttribute('role')).toBe('alert');
  });
});

describe('today card in Spanish', () => {
  function widget(): HTMLElement {
    document.body.innerHTML = '<div id="today-widget" hidden></div>';
    return document.getElementById('today-widget')!;
  }

  it('a trip in progress, with the city it is in', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const el = widget();
    renderTodayWidget([
      trip({ route: [{ city_name: 'Kioto', start_date: '2027-03-01', end_date: '2027-03-05', lat: 1, lng: 2 }] } as Partial<ApiTrip>),
    ]);
    expect(el.hidden).toBe(false);
    expect(text(el.querySelector('.today-widget-eyebrow'))).toBe('En curso');
    expect(text(el.querySelector('h2'))).toBe('Japón está en marcha');
    expect(text(el.querySelector('.today-widget-line'))).toBe('Ahora mismo estás en Kioto');
    expect(el.querySelector('.today-widget-line strong')?.textContent).toBe('Kioto');
    expect(text(el.querySelector('a'))).toBe('Abrir itinerario');
  });

  it('the next trip, with the countdown and the date formatted for the language', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const el = widget();
    renderTodayWidget([trip({ start_date: '2027-03-04', end_date: '2027-03-09' })]);
    expect(text(el.querySelector('.today-widget-eyebrow'))).toBe('Próximo');
    expect(text(el.querySelector('h2'))).toBe('Próximo viaje: Japón');
    expect(text(el.querySelector('.today-widget-line'))).toBe('Salís en 1 día, el 4 mar 2027');
    expect(text(el.querySelector('a'))).toBe('Ver itinerario');
  });

  it('the same card in English keeps its wording and now formats the date', () => {
    setLocale('en');
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const el = widget();
    renderTodayWidget([trip({ name: 'Japan', start_date: '2027-03-13', end_date: '2027-03-19' })]);
    expect(text(el.querySelector('.today-widget-line'))).toBe('Departing in 10 days on 13 Mar 2027');
  });

  it('never parses markup from a trip or a city name', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const el = widget();
    renderTodayWidget([
      trip({ name: '<img src=x onerror=alert(1)>', route: [{ city_name: '<b>x</b>', start_date: '2027-03-01', end_date: '2027-03-05', lat: 1, lng: 2 }] } as Partial<ApiTrip>),
    ]);
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('b')).toBeNull();
    expect(text(el.querySelector('h2'))).toContain('<img');
  });
});

describe('messages around the dashboard in Spanish', () => {
  it('create-trip validation', () => {
    const empty = validateTripForm({ name: '  ', description: '', start_date: '', end_date: '', cover: '' });
    expect(empty.errors.name).toBe('Ponele un nombre a tu viaje.');
    const long = validateTripForm({ name: 'x'.repeat(256), description: '', start_date: '', end_date: '', cover: '' });
    expect(long.errors.name).toBe('Mantené el nombre por debajo de 255 caracteres.');
    const dates = validateTripForm({ name: 'A', description: '', start_date: '2027-03-09', end_date: '2027-03-01', cover: '' });
    expect(dates.errors.end_date).toBe('El viaje no puede terminar antes de empezar.');
    const year = validateTripForm({ name: 'A', description: '', start_date: '20260-10-13', end_date: '', cover: '' });
    expect(year.errors.start_date).toBe('El año debe tener cuatro dígitos, de 0001 a 9999.');
  });

  it('a 422 from the server is mapped to Spanish by the issue, never shown as the server wrote it', () => {
    const mapped = mapServerIssues([
      { path: 'name', code: 'too_small', params: { minimum: 1, inclusive: true, exact: false, type: 'string' }, message: 'String must contain at least 1 character(s)' },
      { path: 'end_date', code: 'date_order', params: { start: 'start_date', end: 'end_date' }, message: 'end_date must be on or after start_date' },
      { path: 'cover_image_url', code: 'invalid_string', params: { validation: 'url' }, message: 'Invalid url' },
    ]);
    expect(mapped.name).toBe('Ponele un nombre a tu viaje.');
    expect(mapped.end_date).toBe('El viaje no puede terminar antes de empezar.');
    expect(mapped.cover).toBe('El enlace debe empezar con http:// o https://');
  });

  it('deleted-trip notice and offline banner', () => {
    expect(tripDeletedMessage('Japón')).toBe('Se eliminó el viaje “Japón”');
    expect(tripDeletedMessage('  ')).toBe('Viaje eliminado');
    expect(describeOffline(false, 0)?.title).toBe('Estás sin conexión');
    expect(describeOffline(true, 2)?.title).toBe('No se puede conectar con el servidor');
  });
});
