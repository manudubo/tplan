// The trip page in Spanish (I18N-01 step 5) and the same pieces in English, which must read exactly as before.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { buildCityCard, buildHotelPopup, buildLegendItem, buildPopup } from '@/pages/tripDetail';
import { initI18n } from '@/i18n';
import { setLocale } from '@/i18n/locale';
import { describeTripError, summarizeTrip, type TripStop } from '@/modules/tripView';
import { renderTodayCard } from '@/modules/todayCard';
import { formatCountdown } from '@/modules/countdown';
import { describeCountries, displayWrittenCountry, tripCountryLabels } from '@/modules/countries';
import { apiDayToDay, apiDestinationToCityData } from '@/modules/tripAdapter';
import { describeOffline } from '@/modules/offlineBanner';
import { offlineBannerText } from '@/modules/tripCache';
import { ROLE_HELP, ROLE_LABEL, readOnlyReason } from '@/modules/collaboration';
import { describeTransitName, describeTransitTimes, TRANSIT_MODES, transitLegViews } from '@/modules/transits';
import { buildTransitItem } from '@/modules/transitView';
import { describePeriod, renderWeatherView, type WeatherView } from '@/modules/tripWeather';
import { getWeatherCondition } from '@/modules/weatherIcons';
import { problemMessage, renderFeedItems } from '@/modules/cityFeed';
import { classifyFailure, failureText } from '@/modules/failure';
import { CALENDAR_TEXT, calendarErrorText } from '@/modules/calendarLink';
import { hintText, zoomTitles } from '@/modules/mapGestures';
import type { ApiTrip } from '@/types';
import { ApiError } from '@/api/client';

const text = (el: Element | null | undefined): string => (el?.textContent ?? '').trim();
const page = (name: string): string => {
  const html = readFileSync(resolve(__dirname, '..', name), 'utf8');
  return html.slice(html.indexOf('<head>'), html.indexOf('</html>'));
};

const stop = (over: Partial<TripStop> = {}): TripStop => ({
  key: '1', index: 0, number: 1, name: 'Kioto', label: 'Kioto', dates: '2–3 mar', coords: [35, 135], color: '#ff3b30', dayCount: 2, placeCount: 1, ...over,
});

function trip(over: Partial<ApiTrip> = {}): ApiTrip {
  return {
    id: '5', user_id: 'u', name: 'Japón', description: null, start_date: '2027-03-01', end_date: '2027-03-08',
    cover_image_url: null, is_public: false, public_slug: null,
    destinations: [{
      id: 'd1', trip_id: '5', city_name: 'Kioto', country: 'Japan', start_date: '2027-03-01', end_date: '2027-03-05',
      lat: 35, lng: 135, zoom_level: 10, order_index: 0, days: [],
    }],
    ...over,
  } as ApiTrip;
}

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.lang = 'en';
});

describe('trip.html', () => {
  it('in Spanish: lang, title and every marked text and attribute', () => {
    setLocale('es');
    document.documentElement.innerHTML = page('trip.html');
    initI18n();
    expect(document.documentElement.lang).toBe('es');
    expect(document.title).toBe('Viaje – Itinerario');
    expect(text(document.getElementById('trip-title'))).toBe('Cargando el viaje…');
    expect(text(document.getElementById('copy-link-btn'))).toBe('Copiar enlace público');
    expect(text(document.getElementById('trip-edit-link'))).toBe('Editar viaje');
    expect(document.getElementById('trip-stats')?.getAttribute('aria-label')).toBe('Resumen del viaje');
    expect(text(document.getElementById('overview-cities-title'))).toBe('Ciudades');
    expect(text(document.getElementById('overview-transits-title'))).toBe('Traslados');
    expect(document.getElementById('map')?.getAttribute('aria-label')).toBe('Mapa del viaje');
    expect(document.getElementById('hotel-btn')?.getAttribute('title')).toBe('Ir al hotel');
    expect(document.getElementById('hotel-btn')?.getAttribute('aria-label')).toBe('Centrar el mapa en el hotel');
    expect(document.getElementById('day-selector')?.getAttribute('aria-label')).toBe('Filtrar por día');
    expect(text(document.getElementById('weather-title'))).toBe('Clima y pronóstico');
    expect(text(document.getElementById('news-title'))).toBe('Noticias');
    expect(text(document.getElementById('events-title'))).toBe('Eventos');
    expect(text(document.querySelector('.countdown-label'))).toBe('días');
    expect(text(document.querySelector('.trip-feed-note'))).toMatch(/^Titulares de Google Noticias/);
  });

  it('in English: untouched', () => {
    document.documentElement.innerHTML = page('trip.html');
    initI18n();
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe('Trip – Itinerary');
    expect(text(document.getElementById('overview-cities-title'))).toBe('Cities');
    expect(text(document.getElementById('weather-title'))).toBe('Weather & Forecast');
  });
});

describe('trip page pieces, Spanish and English', () => {
  describe('es', () => {
    beforeEach(() => setLocale('es'));

    it('popups, hotel popup, city card and legend item', () => {
      const day = { label: 'Dom 22', color: '#ff3b30', activities: [] };
      const popup = buildPopup({ name: 'Templo', coords: [35, 135], notes: null, optional: 'A' }, day, 'https://maps.example/x');
      expect(popup).toContain('Opción A');
      expect(popup).toContain('Ver en Maps');
      expect(popup).toContain('Cómo llegar');
      expect(buildHotelPopup({ name: 'Ryokan', coords: [35, 135] } as never, null)).toContain('Alojamiento');
      const card = buildCityCard(stop({ coords: null }), 'trip.html?tripId=5&destIndex=0');
      expect(text(card.querySelector('.city-nopin'))).toBe('Sin ubicación todavía');
      expect(text(card.querySelector('small'))).toBe('2–3 mar · 2 días · 1 lugar');
      expect(text(buildCityCard(stop({ dates: '', dayCount: 0, placeCount: 0 }), '#').querySelector('small'))).toBe('Aún sin fechas');
      const item = buildLegendItem({ name: 'Templo', coords: [35, 135], notes: null }, 0, day, 'Kioto');
      expect(item.querySelector('a')?.getAttribute('aria-label')).toBe('Ver Templo en Google Maps');
      expect(item.querySelector('a.directions')?.getAttribute('aria-label')).toBe('Cómo llegar a Templo');
    });

    it('errors by status, never the server text', () => {
      const e = (status: number) => describeTripError(new ApiError(status, 'x', 'Server wording'), 'owner');
      expect(e(401)).toMatchObject({ title: 'Sesión vencida', message: 'Tu sesión terminó. Iniciá sesión para continuar.' });
      expect(e(404)).toMatchObject({ title: 'No se encontró el viaje' });
      expect(e(403)).toMatchObject({ title: 'Sin acceso a este viaje', message: 'No tenés acceso a este viaje. Pedile al dueño el enlace público.' });
      expect(e(500)).toMatchObject({ title: 'No pudimos cargar el viaje', retryable: true });
      expect(describeTripError(new ApiError(404, 'x'), 'public')).toMatchObject({ title: 'El viaje compartido no está disponible' });
      for (const s of [401, 403, 404, 500]) expect(JSON.stringify(e(s))).not.toContain('Server wording');
    });

    it('today card, countdown, countries', () => {
      const el = document.createElement('div');
      renderTodayCard(el, trip(), new Date(2027, 2, 3, 12));
      expect(text(el.querySelector('h2'))).toBe('Hoy en Kioto');
      expect(text(el.querySelector('li'))).toBe('Todavía no hay actividades planificadas.');
      renderTodayCard(el, trip({ start_date: '2027-03-10', end_date: '2027-03-12' }), new Date(2027, 2, 3, 12));
      expect(text(el.querySelector('h2'))).toBe('El viaje empieza en 7 días');
      expect(text(el.querySelector('.today-widget-line'))).toMatch(/^Primera parada: Kioto/);
      expect(formatCountdown({ days: 1, hours: 2, minutes: 3 }).spoken).toBe('1 día, 2 horas y 3 minutos para el viaje');
      expect(describeCountries(['ES', 'PT'])).toBe('España y Portugal');
      expect(describeCountries(['ES', 'PT', 'FR', 'IT', 'DE'])).toBe('España, Portugal, Francia y 2 más');
      expect(tripCountryLabels({ countries: ['JP'], destinations: [] })).toEqual(['Japón']);
    });

    it('saved days, ranges and written countries follow the language, not English (UX-09)', () => {
      const day = { id: 'd', date: '2026-04-06', label: null, color_hex: null, order_index: 0, activities: [] };
      expect(apiDayToDay(day).label).toBe('Lun 6');
      const city = { id: '1', trip_id: '1', city_name: 'Kioto', country: 'Japan', start_date: '2026-04-05', end_date: null, lat: 35, lng: 135, zoom_level: 12, order_index: 0, days: [] };
      expect(apiDestinationToCityData(city).dates).toBe('Desde 5 abr 2026');
      expect(apiDestinationToCityData({ ...city, start_date: null, end_date: '2026-04-09' }).dates).toBe('Hasta 9 abr 2026');
      expect(tripCountryLabels({ countries: [], destinations: [{ country: 'Japan' }, { country: 'Japón' }] })).toEqual(['Japón']);
      expect(displayWrittenCountry(' Japan ')).toBe('Japón');
      expect(displayWrittenCountry('Atlantis')).toBe('Atlantis');
      expect(readFileSync(resolve(__dirname, '../src/pages/tripDetail.ts'), 'utf8')).not.toContain('`Map of');
    });

    it('offline copy, banner, roles and the read-only reason', () => {
      expect(offlineBannerText(Date.UTC(2027, 0, 3, 9, 5))).toMatch(/^Sin conexión: mostrando la copia guardada el /);
      expect(describeOffline(false, 0)?.title).toBe('Estás sin conexión');
      expect(ROLE_LABEL.viewer).toBe('Lector');
      expect(ROLE_HELP.viewer).toBe('Puede ver todo el viaje. No puede cambiar nada.');
      expect(readOnlyReason({ role: 'viewer', permissions: [], owner_name: 'Ana' } as never)).toBe(
        'Solo lectura. Tenés el rol de Lector en este viaje, que es de Ana. Pedile a Ana el rol de Editor si necesitás hacer cambios.',
      );
    });

    it('transport legs: kind, times, name, item', () => {
      expect(TRANSIT_MODES.map((m) => m.label)).toEqual(['Vuelo', 'Tren', 'Ómnibus', 'Auto', 'Ferry', 'Otro']);
      expect(describeTransitName({ mode: 'train', carrier: 'Hikari', number: '503' })).toBe('Tren Hikari 503');
      expect(describeTransitTimes({ depart_at: '2027-03-01T09:30', arrive_at: '2027-03-01T11:45' })).toMatch(/^[a-zñáéíóú]+\.?,? 1 mar, 09:30 a 11:45$/i);
      expect(describeTransitTimes({ depart_at: null, arrive_at: '2027-03-01T11:45' })).toMatch(/^Llega /);
      const li = buildTransitItem({
        id: '1', mode: 'train', name: 'Tren Hikari 503', route: 'Tokio a Kioto', fromIndex: 0, toIndex: 1, places: '', when: '', reference: 'AB12', notes: '',
      }, 1);
      expect(text(li.querySelector('.transit-route'))).toBe('Llegada: Tokio a Kioto');
      expect(text(li.querySelector('.transit-ref'))).toBe('Código de reserva AB12');
    });

    it('transport legs: the route and the places say "a", never a fixed English "to" (FM2-13)', () => {
      const [leg] = transitLegViews(
        [{ id: 9, from_destination_id: 1, to_destination_id: 2, mode: 'train', from_place: 'Tokio Est.', to_place: 'Kioto Est.' } as never],
        [{ id: 1, city_name: 'Tokio' }, { id: 2, city_name: 'Kioto' }],
      );
      expect(leg!.route).toBe('Tokio a Kioto');
      expect(leg!.places).toBe('Tokio Est. a Kioto Est.');
    });

    it('weather: periods, headline, conditions, states', () => {
      expect(describePeriod({ kind: 'current', reason: 'past' })).toBe('Esta estadía ya terminó. Se muestra el clima actual.');
      expect(describePeriod({ kind: 'forecast', start: '2027-03-01', end: '2027-03-03' } as never)).toMatch(/^Pronóstico del 1 al 3 mar/);
      expect(getWeatherCondition(61)).toBe('Lluvia');
      expect(getWeatherCondition(99)).toBe('Variable');
      const view: WeatherView = {
        period: { kind: 'current', reason: 'undated' },
        headline: { kind: 'now', temp: 12.4, code: 0, date: null },
        days: [],
      } as never;
      const box = document.createElement('div');
      renderWeatherView(box, view);
      expect(box.querySelector('.weather-temp')?.getAttribute('aria-label')).toBe('Temperatura actual: 12 grados');
      expect(text(box.querySelector('.weather-condition'))).toBe('Despejado');
    });

    it('news and events: states and the link note', () => {
      expect(problemMessage('news', new TypeError('x'))).toBe('Las noticias no están disponibles por ahora.');
      expect(problemMessage('events', new ApiError(429, 'rate_limited', 'Server wording'))).toBe('Los eventos no están disponibles por ahora.');
      // The sentence of each kind is shared (modules/failure.ts) and Argentine Spanish (WP-03).
      expect(failureText(classifyFailure(new ApiError(429, 'rate_limited', 'Server wording', [], 30)))).toBe('Demasiadas solicitudes. Esperá 30 segundos y probá de nuevo.');
      expect(failureText(classifyFailure(new ApiError(429, 'rate_limited')))).toBe('Demasiadas solicitudes. Esperá un momento y probá de nuevo.');
      expect(failureText(classifyFailure(new ApiError(502, 'x')))).toBe('El servidor tuvo un problema. Probá de nuevo en un momento.');
      expect(failureText(classifyFailure(new TypeError('x')))).toBe('No pudimos conectar con el servidor. Revisá tu conexión y probá de nuevo.');
      expect(failureText(classifyFailure(new ApiError(401, 'x')))).toBe('Tu sesión terminó. Iniciá sesión para continuar.');
      expect(problemMessage('news', new ApiError(403, 'email_not_verified'))).toBe('Verificá tu correo electrónico para ver esto.');
      const box = document.createElement('div');
      renderFeedItems(box, [{ title: 'Titular', url: 'https://example.com/a', source: 'Fuente', publishedAt: null } as never]);
      expect(box.querySelector('a')?.textContent).toContain('(se abre en una pestaña nueva)');
    });

    it('calendar panel text and errors', () => {
      expect(CALENDAR_TEXT.toggle).toBe('Agregar al calendario');
      expect(CALENDAR_TEXT.retry).toBe('Reintentar');
      expect(CALENDAR_TEXT.cancel).toBe('Cancelar');
      expect(calendarErrorText(429)).toMatch(/^Demasiados cambios/);
      expect(calendarErrorText(403)).toBe('Solo el dueño del viaje puede cambiar el enlace de calendario.');
      expect(calendarErrorText(undefined)).toMatch(/^No se pudo conectar con el servidor/);
    });

    it('map hints follow the language, with the voseo copy', () => {
      expect(hintText('touch')).toBe('Usá dos dedos para mover el mapa');
      expect(zoomTitles().zoomInTitle).toBe('Acercar');
    });
  });

  describe('en: unchanged', () => {
    it('keeps the wording the rest of the suite asserts', () => {
      const day = { label: 'Sun 22', color: '#ff3b30', activities: [] };
      expect(buildPopup({ name: 'Temple', coords: [35, 135], notes: null, optional: 'A' }, day, 'https://maps.example/x')).toContain('Option A');
      expect(text(buildCityCard(stop({ coords: null }), '#').querySelector('small'))).toBe('2–3 mar · 2 days · 1 place');
      expect(describeTripError(new ApiError(404, 'x'), 'owner').title).toBe('Trip not found');
      expect(formatCountdown({ days: 1, hours: 2, minutes: 3 }).spoken).toBe('1 day, 2 hours and 3 minutes until the trip');
      expect(describeCountries(['ES', 'PT', 'FR', 'IT', 'DE'])).toBe('Spain, Portugal, France and 2 more');
      expect(describeCountries(['ES', 'PT'])).toBe('Spain and Portugal');
      expect(TRANSIT_MODES.map((m) => m.label)).toEqual(['Flight', 'Train', 'Bus', 'Car', 'Ferry', 'Other']);
      expect(summarizeTrip(trip(), new Date(2027, 2, 3)).phaseLabel).toBe('Day 3 of 8');
      expect(hintText('touch')).toBe('Use two fingers to move the map');
    });
  });
});
