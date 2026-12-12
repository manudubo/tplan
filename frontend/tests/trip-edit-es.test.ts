// The trip editor in Spanish (I18N-01 step 6): the views, validations, dialogs, dates and errors speak the active language,
// never show a message key, never put server text in front of a Spanish reader, and English stays what it was.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '@/i18n';
import { accessOf } from '@/modules/collaboration';
import { ApiError } from '@/api/client';
import type { BudgetApi } from '@/api/budgetApi';
import { EditorStore, type EditorApi } from '@/pages/trip-edit/store';
import { SaveQueue } from '@/pages/trip-edit/saveQueue';
import { PlaceSearch } from '@/pages/trip-edit/placeSearch';
import { mountTripView } from '@/pages/trip-edit/views/tripView';
import { mountShareView } from '@/pages/trip-edit/views/shareView';
import { mountRouteView } from '@/pages/trip-edit/views/routeView';
import { mountBudgetView } from '@/pages/trip-edit/views/budgetView';
import { inviteErrorText, inviteSentText } from '@/pages/trip-edit/views/collaboratorsPanel';
import { createCountryPicker } from '@/pages/trip-edit/ui/countryPicker';
import { chipLabel, dayColorName, pinnedPlaceName, shortRange, validateTripForm } from '@/pages/trip-edit/model';
import { saveErrorMessage, genericSaveError } from '@/pages/trip-edit/formHelpers';
import { describeLoss, deleteTripErrorMessage } from '@/modules/deleteTripDialog';
import { distanceNotice } from '@/modules/placeScope';
import { validateTransitFields } from '@/modules/transits';
import { isUsablePlaceName } from '@/modules/mapsLink';
import { pickHintText } from '@/pages/trip-edit/ui/pickHint';
import { previewSummary, publishedPreview } from '@/pages/trip-edit/sharePreview';
import type { ViewCtx } from '@/pages/trip-edit/views/types';
import type { ApiTrip } from '@/types';

const trip = (over: Partial<ApiTrip> = {}): ApiTrip => ({
  id: '7', user_id: '1', name: 'Mi viaje', description: null, start_date: '2026-02-22', end_date: '2026-02-24',
  cover_image_url: null, is_public: false, public_slug: null, destinations: [], ...over,
});

function ctxFor(t: ApiTrip = trip(), isNew = false): ViewCtx {
  const api = new Proxy({}, { get: () => vi.fn(async () => ({})) }) as unknown as EditorApi;
  const store = new EditorStore(t, api, new SaveQueue({ retryDelaysMs: [] }), { debounceMs: 10 });
  return {
    store, go: vi.fn(), access: accessOf(null),
    createSearch: () => new PlaceSearch({ search: async () => [], mode: 'direct' }),
    pickOnMap: vi.fn(), isPicking: () => false, focusOnMap: vi.fn(), isNew,
    createTrip: vi.fn(async () => {}),
    tripPageUrl: (id) => `https://x/trip.html?tripId=${id}`,
    publicPageUrl: (s) => `https://x/trip.html?slug=${s}`,
    copyText: vi.fn(async () => true), highlight: vi.fn(), confirmDeleteTrip: vi.fn(),
  };
}

const KEY_LEAK = /\b(?:editor|common|collab|transit|countries)\.[a-zA-Z]+(?:\.[a-zA-Z_]+)*\b/;
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { setLocale('en'); });

describe('editor views in Spanish', () => {
  beforeEach(() => { setLocale('es'); });

  it('trip step: labels, hints and the day count', () => {
    document.body.append(mountTripView(ctxFor()).el);
    const text = document.body.textContent ?? '';
    expect(text).toContain('Datos del viaje');
    expect(text).toContain('Nombre del viaje');
    expect(text).toContain('Zona de peligro');
    expect(document.getElementById('trip-length')!.textContent).toBe('3 días');
    expect(document.getElementById('delete-trip-btn')!.textContent).toBe('Eliminar viaje…');
    expect(text).not.toMatch(KEY_LEAK);
  });

  it('new trip: the lead and the button', () => {
    document.body.append(mountTripView(ctxFor(trip({ name: '' }), true)).el);
    expect(document.getElementById('metadata-save-btn')!.textContent).toBe('Crear el viaje y continuar');
    expect(document.body.textContent).toContain('Poné un nombre a tu viaje');
  });

  it('share step: checklist, visibility and revoke texts', () => {
    document.body.append(mountShareView(ctxFor(trip({ is_public: true, public_slug: null }))).el);
    const text = document.body.textContent ?? '';
    expect(text).toContain('Revisar y compartir');
    expect(text).toContain('Hacer público este viaje');
    expect(text).toContain('Se está creando tu enlace…');
    expect(document.getElementById('share-stats')!.textContent).toBe('0 destinos · 0 días planificados · 0 lugares');
    expect(text).not.toMatch(KEY_LEAK);
  });

  it('route step: empty state and search copy', () => {
    document.body.append(mountRouteView(ctxFor()).el);
    const text = document.body.textContent ?? '';
    expect(text).toContain('¿Dónde empieza tu viaje?');
    expect(text).toContain('Tu ruta');
    expect(text).not.toMatch(KEY_LEAK);
  });

  it('budget: Spanish labels, currency names and no server text', async () => {
    const api = {
      getBudget: vi.fn(async () => ({ base_currency: 'USD', rates: [] })),
      listExpenses: vi.fn(async () => []),
      createExpense: vi.fn(async () => { throw new ApiError(422, 'validation_error', 'Server says no', [{ path: 'description', message: 'Server says no' }]); }),
    } as unknown as BudgetApi;
    const view = mountBudgetView(ctxFor(), { api, today: () => '2026-03-01' });
    document.body.append(view.el);
    await flush();
    const text = document.body.textContent ?? '';
    expect(text).toContain('Presupuesto');
    expect(text).toContain('Planificado frente a real');
    expect(text).toContain('Moneda principal');
    expect(text).toContain('USD - dólar estadounidense');
    (document.getElementById('expense-description') as HTMLInputElement).value = 'Cena';
    (document.getElementById('expense-amount') as HTMLInputElement).value = '12,50';
    (document.getElementById('expense-form') as HTMLFormElement).requestSubmit();
    await flush();
    const err = document.getElementById('expense-form-error')!.textContent ?? '';
    expect(err).toBe('No se pudo guardar. Revisá tu conexión e intentá de nuevo.');
    expect(document.body.textContent).not.toMatch(KEY_LEAK);
  });

  it('validation messages and names follow the language', () => {
    expect(validateTripForm({ name: '', description: '', start_date: '', end_date: '', cover: '' }).errors.name).toBeTruthy();
    expect(chipLabel('2026-02-22')).toBe('dom 22 feb');
    expect(shortRange('2026-02-22', '2026-03-01')).toBe('22 feb – 1 mar');
    expect(dayColorName(0)).toBe('Rojo');
    expect(pinnedPlaceName()).toBe('Lugar marcado');
    expect(validateTransitFields({ mode: '', number: '', depart_at: '', arrive_at: '', carrier: '', from_place: '', to_place: '', reference_code: '', notes: '' }).errors.mode).toBe('Elegí el tipo de transporte.');
  });

  it('errors come from the status, never from the server text', () => {
    expect(genericSaveError()).toBe('No se pudo guardar. Revisá tu conexión e intentá de nuevo.');
    const msg = saveErrorMessage(new ApiError(422, 'validation_error', 'Server text', [{ path: 'name', message: 'Server text' }]));
    expect(msg).not.toContain('Server text');
    const coded = new ApiError(422, 'validation_error', 'x', [
      { path: 'name', code: 'too_small', params: { minimum: 1, type: 'string' }, message: 'String must contain at least 1 character(s)' },
    ]);
    expect(saveErrorMessage(coded)).toBe('Revisá el formulario: Completá este campo.');
    expect(inviteErrorText(429)).toBe('Enviaste muchas invitaciones. Esperá un rato e intentá de nuevo.');
    expect(inviteSentText()).toContain('Invitación guardada');
    expect(deleteTripErrorMessage(new ApiError(409, 'conflict', 'x'))).toBe('El viaje se estaba modificando en ese mismo momento. Intentá de nuevo.');
    expect(deleteTripErrorMessage(new Error('boom'))).toBe('No se pudo conectar con el servidor. Revisá tu conexión e intentá de nuevo.');
  });

  it('delete dialog loss, place scope and pick hint', () => {
    expect(describeLoss({ cities: 2, days: 3, places: 1 })).toBe('Tiene 2 destinos, 3 días con planes y 1 lugar.');
    expect(describeLoss({ cities: 0, days: 0, places: 0 })).toBe('Todavía no tiene destinos ni lugares.');
    expect(distanceNotice('Madrid')).toBe('Solo se muestran lugares a menos de 400 km de Madrid');
    expect(pickHintText(true)).toContain('Tocá el mapa');
    expect(pickHintText(false)).toContain('mapa');
  });

  it('public preview summary and country picker status', () => {
    const t = trip();
    expect(previewSummary(publishedPreview({ ...t, destinations: [] } as never))).toContain('0 destinos');
    const picker = createCountryPicker({ label: 'Países', selected: [], onChange: () => {} });
    document.body.append(picker.el);
    picker.input.value = 'jap';
    picker.input.dispatchEvent(new Event('input'));
    expect(picker.el.textContent).toContain('Japón');
  });

  it('the placeholder name is not searchable in either language (drift guard for mapsLink.ts)', () => {
    expect(isUsablePlaceName(pinnedPlaceName())).toBe(false);
    setLocale('en');
    expect(isUsablePlaceName(pinnedPlaceName())).toBe(false);
  });
});

describe('editor in English is unchanged', () => {
  it('keeps the English wording and the en-GB dates', () => {
    expect(chipLabel('2026-02-22')).toBe('Sun 22 Feb');
    expect(shortRange('2026-02-22', '2026-03-01')).toBe('22 Feb – 1 Mar');
    expect(pinnedPlaceName()).toBe('Pinned place');
    expect(describeLoss({ cities: 1, days: 1, places: 1 })).toBe('It has 1 destination, 1 day with plans and 1 place.');
    expect(genericSaveError()).toBe('Could not save. Check your connection and try again.');
  });

  it('shows the server 422 details translated by code, never the server text (FP-15)', () => {
    const err = new ApiError(422, 'validation_error', 'x', [{ path: 'name', code: 'too_big', params: { maximum: 255, type: 'string' }, message: 'Name is too long' }]);
    expect(saveErrorMessage(err)).toBe('Please check the form: Keep it under 255 characters.');
  });
});
