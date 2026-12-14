// Audit 2026-12-12 REF-03 (and UX-03, step 1): creating a trip starts from where you are going. The create dialog asks
// "Where are you going?" first (the editor's place search), fills the trip name from the place and the start month (the name
// stays editable and a typed name is never overwritten), and the trip is created with that place as its first stop:
// POST /trips, then POST /trips/:id/destinations, the same API contract as before. Behind VITE_FEATURE_DEST_FIRST (on).
// Real dashboard.ts and dashboard.html, mocked keycloak-js, API client and geocoder.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { isDestFirstEnabled } from '@/modules/destFirstFlag';
import { firstStopBody, readPendingTrip, stashPendingTrip, PENDING_KEY, FAILED_STOP_KEY, takeFailedFirstStop } from '@/modules/pendingTrip';
import { DEFAULT_ZOOM } from '@/modules/tripAdapter';
import { runPendingCreate } from '@/pages/trip-edit/pendingCreate';
import type { ApiDestination, ApiTrip } from '@/types';

const h = vi.hoisted(() => ({ nextInit: [] as Array<() => Promise<boolean>> }));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    token: string | undefined;
    tokenParsed: Record<string, unknown> | undefined;
    didInitialize = false;
    init = vi.fn(() => {
      this.didInitialize = true;
      const impl = h.nextInit.shift() ?? (() => new Promise<boolean>(() => {}));
      return impl().then((auth) => {
        this.authenticated = auth;
        this.token = auth ? 'tok' : undefined;
        this.tokenParsed = auth ? { sub: 'user-1', name: 'Test User' } : undefined;
        return auth;
      });
    });
    login = vi.fn(async () => {});
    isTokenExpired = vi.fn(() => false);
    updateToken = vi.fn(async () => true);
  },
}));

vi.mock('@/components/Navbar', () => ({}));
vi.mock('@/components/SearchBar', () => ({}));
vi.mock('@/modules/passkeyCampaign', () => ({
  checkPasskeyCampaign: vi.fn(),
  createPrefsStore: vi.fn(),
  runNewUserOnboarding: vi.fn(),
}));

const api = vi.hoisted(() => ({
  getMe: vi.fn(),
  getMyTrips: vi.fn(),
  createTrip: vi.fn(),
  createDestination: vi.fn(),
  updateMe: vi.fn(),
  EMAIL_NOT_VERIFIED_EVENT: 'travelmap:email-not-verified',
  ApiError: class ApiError extends Error {
    constructor(public status: number, public code: string) { super(code); }
  },
  apiUrl: (p: string) => `http://localhost:8787/api${p}`,
}));
vi.mock('@/api/client', () => api);

const geo = vi.hoisted(() => ({ searchNominatim: vi.fn() }));
vi.mock('@/modules/geocoder', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/geocoder')>()),
  searchNominatim: geo.searchNominatim,
  geocoderMode: () => 'proxy',
  warmGeocoder: () => undefined,
}));

const DASHBOARD_BODY = (() => {
  const html = readFileSync(resolve(__dirname, '..', 'dashboard.html'), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('<script type="module"'));
})();
const read = (p: string): string => readFileSync(resolve(__dirname, '../..', p), 'utf8');

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const KYOTO = { lat: '35.0116', lon: '135.7681', display_name: 'Kyoto, Kyoto Prefecture, Japan' };
const KYOTO_STATION = { lat: '34.9858', lon: '135.7588', display_name: 'Kyoto Station, Shimogyo, Kyoto, Japan' };

function type(id: string, value: string): void {
  const el = $<HTMLInputElement>(id);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function key(id: string, k: string): void {
  $(id).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
}
async function submit(): Promise<void> {
  $('create-trip-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  await sleep(60);
}

async function openDialog(): Promise<void> {
  $<HTMLButtonElement>('new-trip-btn').click();
  await vi.waitFor(() => expect(document.getElementById('create-trip-overlay')).not.toBeNull());
}

/** Type a place, search now (Enter), take the first answer with the arrow keys and Enter. */
async function choose(text: string): Promise<void> {
  type('trip-dest', text);
  key('trip-dest', 'Enter');
  await vi.waitFor(() => expect($('trip-dest-list').hidden).toBe(false));
  key('trip-dest', 'ArrowDown');
  key('trip-dest', 'Enter');
}

beforeEach(async () => {
  h.nextInit.length = 0;
  window.sessionStorage.clear();
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
  api.getMe.mockReset().mockResolvedValue({ id: 1, name: 'Test User', email: 't@e.st' });
  api.getMyTrips.mockReset().mockResolvedValue([]);
  api.createTrip.mockReset().mockResolvedValue({ id: 9, name: 'x', destinations: [] });
  api.createDestination.mockReset().mockResolvedValue({ id: 31, city_name: 'Kyoto' });
  geo.searchNominatim.mockReset().mockResolvedValue([KYOTO, KYOTO_STATION]);
  document.body.innerHTML = DASHBOARD_BODY;
});

afterEach(() => { vi.unstubAllEnvs(); });

async function signedIn(): Promise<void> {
  h.nextInit.push(() => Promise.resolve(true));
  vi.resetModules();
  await import('@/pages/dashboard');
  await vi.waitFor(() => expect(api.getMyTrips).toHaveBeenCalled());
}

describe('the build switch VITE_FEATURE_DEST_FIRST', () => {
  it.each([
    [undefined, true], ['', true], ['true', true], ['anything', true],
    ['false', false], ['0', false], ['off', false], ['no', false], [' OFF ', false],
  ])('%j -> %s', (flag, expected) => {
    expect(isDestFirstEnabled(flag)).toBe(expected);
  });

  it('is wired like the other switches: Dockerfile ARG and ENV, compose build arg, .env.example, the self-hosting doc', () => {
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_FEATURE_DEST_FIRST=/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_DEST_FIRST=${VITE_FEATURE_DEST_FIRST}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_DEST_FIRST: ${FEATURE_DEST_FIRST:-true}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_DEST_FIRST=true$/m);
    expect(read('docs/SELF-HOSTING.md')).toContain('FEATURE_DEST_FIRST');
  });
});

describe('create dialog, switch on: the destination first', () => {
  it('asks "Where are you going?" first, with the focus there, and the name is no longer required', async () => {
    await signedIn();
    await openDialog();
    expect($('trip-dest-group').hidden).toBe(false);
    expect(document.activeElement).toBe($('trip-dest'));
    const fields = Array.from(document.querySelectorAll('#create-trip-form input, #create-trip-form textarea')).map((el) => el.id).filter(Boolean);
    expect(fields[0]).toBe('trip-dest');
    expect(document.querySelector('label[for="trip-name"]')?.textContent).toBe('Trip name');
    expect($<HTMLInputElement>('trip-name').required).toBe(false);
    expect($('trip-dest').getAttribute('role')).toBe('combobox');
  });

  it('a chosen place fills the name, the start month joins it, and Create makes the trip, then its first stop', async () => {
    await signedIn();
    await openDialog();
    await choose('Kyo');
    expect(geo.searchNominatim).toHaveBeenCalledWith('Kyo', expect.anything());
    expect($<HTMLInputElement>('trip-dest').value).toBe('Kyoto');
    expect($('trip-dest-list').hidden).toBe(true);
    expect($('trip-dest-status').textContent).toBe('Chosen: Kyoto, Kyoto Prefecture, Japan');
    expect($<HTMLInputElement>('trip-name').value).toBe('Kyoto');
    type('trip-start', '2027-03-04');
    type('trip-end', '2027-03-08');
    expect($<HTMLInputElement>('trip-name').value).toBe('Kyoto, March 2027');
    await submit();
    expect(api.createTrip).toHaveBeenCalledTimes(1);
    expect(api.createTrip).toHaveBeenCalledWith({ name: 'Kyoto, March 2027', description: null, start_date: '2027-03-04', end_date: '2027-03-08', is_public: false });
    await vi.waitFor(() => expect(api.createDestination).toHaveBeenCalledTimes(1));
    // UX-03: sent with an Idempotency-Key, so the editor can try the same request again without making the stop twice.
    expect(api.createDestination).toHaveBeenCalledWith('9', {
      city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-04', end_date: '2027-03-08', lat: 35.0116, lng: 135.7681, zoom_level: 12, order_index: 0,
    }, { idempotencyKey: expect.any(String) });
  });

  it('UX-03: a first stop that fails is handed to the editor (why, and the same key), never dropped in silence', async () => {
    api.createDestination.mockRejectedValue(Object.assign(new Error('down'), { status: 503, code: 'upstream_unavailable', retryAfterSec: null }));
    await signedIn();
    await openDialog();
    await choose('Kyo');
    await submit();
    await vi.waitFor(() => expect(window.sessionStorage.getItem(FAILED_STOP_KEY)).not.toBeNull());
    const key = (api.createDestination.mock.calls[0]![2] as { idempotencyKey: string }).idempotencyKey;
    const failed = takeFailedFirstStop('9');
    expect(failed).toMatchObject({ tripId: '9', key, body: { city_name: 'Kyoto', lat: 35.0116, lng: 135.7681 }, error: { status: 503, code: 'upstream_unavailable', unreached: false } });
    expect(takeFailedFirstStop('9')).toBeNull(); // taken once
  });

  it('a name the person typed is theirs: choosing a place or a date never overwrites it', async () => {
    await signedIn();
    await openDialog();
    type('trip-name', 'Spring with Ana');
    await choose('Kyo');
    type('trip-start', '2027-03-04');
    expect($<HTMLInputElement>('trip-name').value).toBe('Spring with Ana');
  });

  it('changing the place after the choice drops the choice and the name that only followed it', async () => {
    await signedIn();
    await openDialog();
    await choose('Kyo');
    expect($<HTMLInputElement>('trip-name').value).toBe('Kyoto');
    type('trip-dest', 'Osa');
    expect($<HTMLInputElement>('trip-name').value).toBe('');
  });

  it('nothing chosen and no name: one error on the destination, focus there, nothing sent', async () => {
    await signedIn();
    await openDialog();
    await submit();
    expect(api.createTrip).not.toHaveBeenCalled();
    expect($('trip-dest').getAttribute('aria-invalid')).toBe('true');
    expect($('trip-dest-error').textContent).toBe('Choose where you are going, or type a name for the trip.');
    expect($('trip-dest-error').hidden).toBe(false);
    expect($('trip-name-error').hidden).toBe(true);
    expect(document.activeElement).toBe($('trip-dest'));
    type('trip-dest', 'K');
    expect($('trip-dest-error').hidden).toBe(true);
  });

  it('a place typed but not chosen from the list asks for the choice', async () => {
    await signedIn();
    await openDialog();
    type('trip-dest', 'Kyoto');
    type('trip-name', 'Japan');
    await submit();
    expect(api.createTrip).not.toHaveBeenCalled();
    expect($('trip-dest-error').textContent).toMatch(/Choose the place from the list/);
  });

  it('no place but a name still creates a trip, with no stop (a trip that is not about one place)', async () => {
    await signedIn();
    await openDialog();
    type('trip-name', 'Around the world');
    await submit();
    expect(api.createTrip).toHaveBeenCalledWith(expect.objectContaining({ name: 'Around the world' }));
    await sleep(30);
    expect(api.createDestination).not.toHaveBeenCalled();
  });

  it('Escape closes the list of places, not the dialog', async () => {
    await signedIn();
    await openDialog();
    type('trip-dest', 'Kyo');
    key('trip-dest', 'Enter');
    await vi.waitFor(() => expect($('trip-dest-list').hidden).toBe(false));
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    $('trip-dest').dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect($('trip-dest-list').hidden).toBe(true);
    expect(document.getElementById('create-trip-overlay')).not.toBeNull();
  });
});

describe('UX-03: "Popular in Kyoto" under the chosen place', () => {
  const answer = [
    { name: 'Fushimi Inari-taisha', description: 'shrine', lat: 34.9671, lng: 135.7727, imageUrl: null },
    { name: 'Kinkaku-ji', description: 'temple', lat: 35.0394, lng: 135.7292, imageUrl: null },
    { name: 'Kinkaku-ji', description: 'the same again', lat: 35.0394, lng: 135.7292, imageUrl: null },
    { name: 'Kiyomizu-dera', lat: 34.9949, lng: 135.785, imageUrl: null },
    { name: 'Nijo Castle', lat: 35.0142, lng: 135.7482, imageUrl: null },
    { name: 'Ryoan-ji', lat: 35.0345, lng: 135.7183, imageUrl: null },
    { name: 'Ginkaku-ji', lat: 35.0270, lng: 135.7982, imageUrl: null },
  ];
  const popular = (): HTMLElement => $('trip-dest-popular');
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(global, 'fetch').mockImplementation(async () => new Response(JSON.stringify(answer), { status: 200 }));
  });
  afterEach(() => { fetchSpy.mockRestore(); });

  it('names five well-known places of the chosen place, from the suggestions the editor uses, as plain text', async () => {
    await signedIn();
    await openDialog();
    expect(popular().hidden).toBe(true);
    await choose('Kyo');
    await vi.waitFor(() => expect(popular().hidden).toBe(false));
    expect(String(fetchSpy.mock.calls[0]![0])).toBe('http://localhost:8787/api/suggestions?lat=35.0116&lng=135.7681&city=Kyoto');
    expect(popular().querySelector('.create-dest-popular-title')?.textContent).toBe('Popular in Kyoto');
    expect(Array.from(popular().querySelectorAll('li')).map((li) => li.textContent)).toEqual(['Fushimi Inari-taisha', 'Kinkaku-ji', 'Kiyomizu-dera', 'Nijo Castle', 'Ryoan-ji']);
    expect(popular().querySelector('ul')?.getAttribute('aria-labelledby')).toBe('trip-dest-popular-title');
    expect(popular().querySelectorAll('button, a, input')).toHaveLength(0);
  });

  it('nothing when there is no data for the place (empty answer, error, offline)', async () => {
    fetchSpy.mockImplementation(async () => new Response('[]', { status: 200 }));
    await signedIn();
    await openDialog();
    await choose('Kyo');
    await sleep(30);
    expect(popular().hidden).toBe(true);
    expect(popular().childElementCount).toBe(0);
    type('trip-dest', 'Kyot');
    fetchSpy.mockImplementation(async () => new Response('{}', { status: 503 }));
    await choose('Kyo');
    await sleep(30);
    expect(popular().hidden).toBe(true);
  });

  it('changing the place takes the list away; a late answer for the old place never shows', async () => {
    let release: (r: Response) => void = () => undefined;
    fetchSpy.mockImplementation(() => new Promise<Response>((r) => { release = r; }));
    await signedIn();
    await openDialog();
    await choose('Kyo');
    type('trip-dest', 'Osa');
    release(new Response(JSON.stringify(answer), { status: 200 }));
    await sleep(30);
    expect(popular().hidden).toBe(true);
  });
});

describe('create dialog, switch off: the name-first form, as before', () => {
  it('no destination field, focus on the name, the name required', async () => {
    vi.stubEnv('VITE_FEATURE_DEST_FIRST', 'off');
    await signedIn();
    await openDialog();
    expect($('trip-dest-group').hidden).toBe(true);
    expect(document.activeElement).toBe($('trip-name'));
    expect(document.querySelector('label[for="trip-name"]')?.textContent).toBe('Trip name *');
    expect($<HTMLInputElement>('trip-name').required).toBe(true);
    await submit();
    expect($('trip-name-error').textContent).toMatch(/Give your trip a name/);
  });
});

describe('the editor adds the chosen place after the trip exists (optimistic create)', () => {
  const pending = { name: 'Kyoto, March 2027', description: null, start_date: '2027-03-04', end_date: '2027-03-08', destination: { city_name: 'Kyoto', country: 'Japan', lat: 35.0116, lng: 135.7681 } };
  const made = { id: 9, name: 'Kyoto, March 2027', destinations: [] } as unknown as ApiTrip;
  const stop = { id: 31, city_name: 'Kyoto' } as unknown as ApiDestination;
  const host = (): HTMLElement => { document.body.innerHTML = '<main id="main-content"></main>'; return $('main-content'); };

  it('the stash keeps the place; a damaged one is dropped, the trip kept', () => {
    stashPendingTrip(pending);
    expect(readPendingTrip()?.destination).toEqual(pending.destination);
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ ...pending, destination: { city_name: 'X', country: 'Y', lat: 200, lng: 0 }, at: Date.now(), sent: false }));
    expect(readPendingTrip()?.name).toBe(pending.name);
    expect(readPendingTrip()?.destination).toBeUndefined();
  });

  it('the first stop spans the trip, at the editor zoom, first in order', () => {
    expect(firstStopBody(pending.destination, pending)).toEqual({
      city_name: 'Kyoto', country: 'Japan', start_date: '2027-03-04', end_date: '2027-03-08', lat: 35.0116, lng: 135.7681, zoom_level: DEFAULT_ZOOM, order_index: 0,
    });
    expect(firstStopBody({ ...pending.destination, country: '' }, { start_date: null, end_date: null }).country).toBe('—');
  });

  it('creates the trip, then the stop, and opens the trip with it', async () => {
    stashPendingTrip(pending);
    const create = vi.fn().mockResolvedValue(made);
    const addDestination = vi.fn().mockResolvedValue(stop);
    const onTripExists = vi.fn();
    const onCreated = vi.fn();
    runPendingCreate(host(), readPendingTrip()!, { create, addDestination, onTripExists, onCreated, onBack: vi.fn() });
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(create).toHaveBeenCalledTimes(1);
    expect(onTripExists).toHaveBeenCalledWith(made);
    expect(addDestination).toHaveBeenCalledWith(made, pending.destination);
    expect(onCreated).toHaveBeenCalledWith({ ...made, destinations: [stop] });
    expect(readPendingTrip()).toBeNull();
  });

  it('a stop that fails to save never creates the trip again: the trip opens and the city is named', async () => {
    stashPendingTrip(pending);
    const create = vi.fn().mockResolvedValue(made);
    const onCreated = vi.fn();
    runPendingCreate(host(), readPendingTrip()!, { create, addDestination: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')), onCreated, onBack: vi.fn() });
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(create).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith(made, 'Kyoto');
    expect(document.getElementById('te-creating-error')).toBeNull();
  });
});
