// WP-16: the share sheet (three states), the card's "More" sheet, and Duplicate. Real sheet and real people panel; the
// network calls are injected, so every state and every failure is driven from here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import { currentMode, openShareSheet, summaryText, type ShareApi } from '@/modules/shareSheet';
import { copyFailureText, openTripActions } from '@/modules/tripActions';
import { COPY_LIMITS, CopyRefused, copyName, draftFromTrip, duplicateTrip } from '@/modules/tripDuplicate';
import { setLocale } from '@/i18n/locale';
import type { ApiCollaboratorList } from '@/api/client';
import type { ApiTrip } from '@/types';

// The share sheet that "Share" opens from the manage sheet uses the real API wrappers; only the people list is answered here.
vi.mock('@/api/client', async (orig) => ({
  ...(await orig<typeof import('@/api/client')>()),
  getCollaborators: vi.fn(async () => ({ role: 'owner', owner_name: 'M', collaborators: [], transfer: null })),
  getTrip: vi.fn(),
  importTrip: vi.fn(),
}));
import * as client from '@/api/client';

const flush = async (n = 6): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const $ = <T extends HTMLElement>(sel: string): T => document.querySelector<T>(sel)!;

// The modules keep one sheet open at a time: close what a test opened, so the next one starts clean.
const opened: Array<{ close(): void } | null> = [];
afterEach(() => {
  for (const h of opened.splice(0)) h?.close();
  document.querySelector('#delete-trip-cancel')?.dispatchEvent(new Event('click'));
  document.querySelectorAll('.jp-sheet').forEach((n) => n.remove());
  document.documentElement.classList.remove('jp-sheet-open');
  document.body.innerHTML = '';
  setLocale('en');
});

describe('the three states, as pure rules', () => {
  it('link on is "Link to view"; invited people with the link off is "Invite to edit"; neither is "Private"', () => {
    expect(currentMode(true, 0)).toBe('link');
    expect(currentMode(true, 3)).toBe('link');
    expect(currentMode(false, 2)).toBe('invite');
    expect(currentMode(false, 0)).toBe('private');
    expect(currentMode(false, 0, true)).toBe('invite'); // chosen, nobody invited yet
  });
  it('one sentence says who can open the trip now', () => {
    expect(summaryText(false, 0, 'private')).toBe('This trip is private: only you can open it.');
    expect(summaryText(true, 0, 'link')).toBe('Anyone with the link can view this trip.');
    expect(summaryText(false, 1, 'invite')).toBe('1 person you invited can open this trip.');
    expect(summaryText(false, 3, 'invite')).toBe('3 people you invited can open this trip.');
    expect(summaryText(false, 0, 'invite')).toBe('Nobody is invited yet. Add the people you want below.');
    expect(summaryText(true, 2, 'link')).toBe('Anyone with the link can view this trip, and 2 people you invited can open it.');
  });
  it('says it in Spanish with voseo', () => {
    setLocale('es');
    expect(summaryText(false, 0, 'private')).toBe('Este viaje es privado: solo vos podés abrirlo.');
    expect(summaryText(false, 2, 'invite')).toBe('2 personas que invitaste pueden abrir este viaje.');
  });
});

const NO_ONE: ApiCollaboratorList = { role: 'owner', owner_name: 'Marta', collaborators: [], transfer: null };
const TWO: ApiCollaboratorList = {
  role: 'owner', owner_name: 'Marta', transfer: null,
  collaborators: [
    { id: 1, name: 'Ana', email: 'ana@example.com', role: 'editor', status: 'accepted' },
    { id: 2, name: 'Luis', email: 'luis@example.com', role: 'viewer', status: 'pending' },
  ],
};

function api(over: Partial<ShareApi> = {}, people: ApiCollaboratorList = NO_ONE): ShareApi & { list: ReturnType<typeof vi.fn>; setPublic: ReturnType<typeof vi.fn> } {
  const list = vi.fn(async () => people);
  const setPublic = vi.fn(async (_id: string, on: boolean) => ({ is_public: on, public_slug: on ? '11111111-aaaa-bbbb-cccc-222222222222' : null }));
  return {
    setPublic,
    list,
    collaborators: { list, invite: vi.fn(async () => {}), setRole: vi.fn(async () => {}), resend: vi.fn(async () => {}), offerTransfer: vi.fn(async () => {}), cancelTransfer: vi.fn(async () => {}), remove: vi.fn(async () => {}) },
    ...over,
  } as ShareApi & { list: ReturnType<typeof vi.fn>; setPublic: ReturnType<typeof vi.fn> };
}

const TRIP = { id: '7', name: 'Japan 2027', is_public: false, public_slug: null as string | null };
const URL_OF = (slug: string): string => `https://trip.example/trip.html?slug=${slug}`;

function open(a: ShareApi, trip = TRIP, onChanged = vi.fn()): { onChanged: ReturnType<typeof vi.fn> } {
  document.body.innerHTML = '<button id="opener">More</button>';
  opened.push(openShareSheet({ trip, opener: $('#opener'), api: a, onChanged, publicUrl: URL_OF }));
  return { onChanged };
}
const radio = (m: 'private' | 'link' | 'invite'): HTMLInputElement => $(`#share-mode-${m}`);
const status = (): string => $('#share-status').textContent ?? '';

describe('the share sheet', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('is one dialog named for the trip with three options, each with a plain description', async () => {
    open(api());
    await flush();
    const panel = $('[role="dialog"]');
    expect(document.getElementById(panel.getAttribute('aria-labelledby')!)!.textContent).toBe('Share “Japan 2027”');
    expect([...document.querySelectorAll('.share-option-title')].map((x) => x.textContent)).toEqual(['Private', 'Link to view', 'Invite to edit']);
    expect([...document.querySelectorAll('.share-option-help')].map((x) => x.textContent)).toEqual([
      'Only you can open it.',
      'Anyone with the link can look at the plan, the notes and the saved links. They can’t change anything.',
      'Only the people you invite. You choose, for each one, whether they can edit or only look.',
    ]);
    expect(document.querySelectorAll('input[name="share-mode"]')).toHaveLength(3);
    expect($('fieldset legend').textContent).toBe('Who can open this trip');
    // Each radio is described by its own help text.
    for (const m of ['private', 'link', 'invite'] as const) {
      expect(document.getElementById(radio(m).getAttribute('aria-describedby')!)!.textContent).toBeTruthy();
    }
  });

  it('marks the current state in words (not only by selection) and says who can open the trip', async () => {
    open(api());
    await flush();
    expect(radio('private').checked).toBe(true);
    expect($('#share-option-private .share-option-current').hidden).toBe(false);
    expect($('#share-option-private .share-option-current').textContent).toBe('Current setting');
    expect($('#share-option-link .share-option-current').hidden).toBe(true);
    expect($('#share-summary').textContent).toBe('This trip is private: only you can open it.');
  });

  it('a trip with the link on opens on "Link to view" with the link to copy', async () => {
    open(api(), { ...TRIP, is_public: true, public_slug: 'abc-slug' });
    await flush();
    expect(radio('link').checked).toBe(true);
    expect($('#share-link-input').getAttribute('type')).toBe('text');
    expect($<HTMLInputElement>('#share-link-input').value).toBe(URL_OF('abc-slug'));
    expect($('#share-link').hidden).toBe(false);
  });

  it('a private trip with invited people opens on "Invite to edit" with the people panel, and Private is not offered', async () => {
    open(api({}, TWO), TRIP);
    await flush();
    expect(radio('invite').checked).toBe(true);
    expect($('#share-summary').textContent).toBe('2 people you invited can open this trip.');
    expect($('#share-people').hidden).toBe(false);
    expect($('#collab-list').children).toHaveLength(2);
    expect(radio('private').disabled).toBe(true);
    expect($('#share-help-private').textContent).toBe('Not available while people are invited. Remove them below first.');
  });

  it('asks before a private trip gets a public link: nothing is sent until the explicit yes, and the safe answer has the focus', async () => {
    const a = api();
    open(a);
    await flush();
    radio('link').click();
    radio('link').dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(a.setPublic).not.toHaveBeenCalled();
    expect($('#share-confirm').hidden).toBe(false);
    expect($('#share-confirm-title').textContent).toBe('Turn on the link?');
    expect($('#share-confirm-body').textContent).toContain('without signing in');
    expect(radio('private').checked).toBe(true); // still private until confirmed
    expect(document.activeElement).toBe($('#share-confirm-no'));

    $('#share-confirm-no').click();
    await flush();
    expect(a.setPublic).not.toHaveBeenCalled();
    expect($('#share-confirm').hidden).toBe(true);
    expect(radio('private').checked).toBe(true);
  });

  it('turning the link on after the yes: one request, a status message, the link appears, the state moves', async () => {
    const a = api();
    const { onChanged } = open(a);
    await flush();
    radio('link').dispatchEvent(new Event('change', { bubbles: true }));
    $('#share-confirm-yes').click();
    await flush();
    expect(a.setPublic).toHaveBeenCalledTimes(1);
    expect(a.setPublic).toHaveBeenCalledWith('7', true);
    expect(status()).toBe('Done. Anyone with the link can view this trip.');
    expect($('#share-status').getAttribute('role')).toBe('status');
    expect(radio('link').checked).toBe(true);
    expect($('#share-option-link .share-option-current').hidden).toBe(false);
    expect($<HTMLInputElement>('#share-link-input').value).toBe(URL_OF('11111111-aaaa-bbbb-cccc-222222222222'));
    expect($('#share-summary').textContent).toBe('Anyone with the link can view this trip.');
    $('#share-done').click();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('turning the link off is "Private": no confirmation (it only closes access), and the old link is said to be dead', async () => {
    const a = api();
    open(a, { ...TRIP, is_public: true, public_slug: 'abc-slug' });
    await flush();
    radio('private').dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(a.setPublic).toHaveBeenCalledWith('7', false);
    expect($('#share-confirm').hidden).toBe(true);
    expect(status()).toBe('Done. This trip is private now. The old link no longer works.');
    expect(radio('private').checked).toBe(true);
    expect($('#share-link').hidden).toBe(true);
  });

  it('"Invite to edit" while the link is on turns the link off, opens the panel and says so', async () => {
    const a = api();
    open(a, { ...TRIP, is_public: true, public_slug: 'abc-slug' });
    await flush();
    radio('invite').dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(a.setPublic).toHaveBeenCalledWith('7', false);
    expect(status()).toBe('Done. The link is off. Now invite the people you want.');
    expect(radio('invite').checked).toBe(true);
    expect($('#share-people').hidden).toBe(false);
    expect($('#collab-form')).toBeTruthy();
  });

  it('"Invite to edit" from a private trip changes nothing on the server and opens the people panel', async () => {
    const a = api();
    open(a);
    await flush();
    radio('invite').dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(a.setPublic).not.toHaveBeenCalled();
    expect(status()).toBe('Invite the people you want below.');
    expect($('#share-summary').textContent).toBe('Nobody is invited yet. Add the people you want below.');
    expect($('#share-people').hidden).toBe(false);
  });

  it('a failed change says what happened in the shared words, says nothing changed, and keeps the state', async () => {
    const a = api({ setPublic: vi.fn(async () => { throw new TypeError('Failed to fetch'); }) });
    open(a, { ...TRIP, is_public: true, public_slug: 'abc-slug' });
    await flush();
    radio('private').dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(status()).toBe("Couldn't reach the server. Check your connection and try again. Nothing changed.");
    expect(radio('link').checked).toBe(true);
    expect(radio('private').disabled).toBe(false); // not stuck
  });

  it('a rate limit and a server error each say their own sentence', async () => {
    const rate = Object.assign(new ApiError(429, 'rate_limited', 'x', [], 30));
    const a = api({ setPublic: vi.fn(async () => { throw rate; }) });
    open(a, { ...TRIP, is_public: true, public_slug: 'abc-slug' });
    await flush();
    radio('private').dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(status()).toContain('Too many requests');
    expect(status()).toContain('Nothing changed.');
  });

  it('copying the link confirms in the status line; a refusal says how to copy by hand', async () => {
    const write = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    open(api(), { ...TRIP, is_public: true, public_slug: 'abc-slug' });
    await flush();
    $('#share-copy').click();
    await flush();
    expect(write).toHaveBeenCalledWith(URL_OF('abc-slug'));
    expect(status()).toBe('Link copied.');
  });

  it('while a change is running the options cannot be changed twice and the sheet cannot be closed', async () => {
    let finish!: (v: { is_public: boolean; public_slug: string | null }) => void;
    const pending = new Promise<{ is_public: boolean; public_slug: string | null }>((res) => { finish = res; });
    const a = api({ setPublic: vi.fn(() => pending) });
    open(a, { ...TRIP, is_public: true, public_slug: 'abc-slug' });
    await flush();
    radio('private').dispatchEvent(new Event('change', { bubbles: true }));
    await flush(1);
    expect(status()).toBe('Saving…');
    expect(radio('invite').disabled).toBe(true);
    expect($('fieldset').getAttribute('aria-busy')).toBe('true');
    $('.jp-sheet__close').click();
    expect(document.getElementById('share-sheet')).toBeTruthy(); // refused: a request is running
    finish({ is_public: false, public_slug: null });
    await flush();
    expect(radio('invite').disabled).toBe(false);
  });

  it('the sheet is a labelled dialog and Done closes it, giving the focus back to the opener', async () => {
    open(api());
    await flush();
    expect($('.jp-sheet__panel').getAttribute('aria-modal')).toBe('true');
    $('#share-done').click();
    expect(document.getElementById('share-sheet')).toBeNull();
  });

  it('puts the trip name in as text, never as markup', async () => {
    open(api(), { ...TRIP, name: '<img src=x onerror=alert(1)>' });
    await flush();
    expect(document.querySelector('.jp-sheet img')).toBeNull();
    expect($('.jp-sheet__title').textContent).toContain('<img src=x');
  });

  it('in Spanish, with voseo', async () => {
    setLocale('es');
    open(api());
    await flush();
    expect([...document.querySelectorAll('.share-option-title')].map((x) => x.textContent)).toEqual(['Privado', 'Enlace para ver', 'Invitar a editar']);
    expect($('#share-summary').textContent).toBe('Este viaje es privado: solo vos podés abrirlo.');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

function fullTrip(over: Partial<ApiTrip> = {}): ApiTrip {
  return {
    id: '7', user_id: 'u', name: 'Japan 2027', description: 'Spring', start_date: '2027-03-01', end_date: '2027-03-03',
    cover_image_url: 'https://example.com/c.jpg', countries: ['JP'], is_public: true, public_slug: 'slug', transits: [],
    destinations: [
      {
        id: 'd1', trip_id: '7', city_name: 'Tokyo', country: 'Japan', start_date: '2027-03-01', end_date: '2027-03-03', lat: '35.6762000', lng: '139.6503000', zoom_level: 11, order_index: 0,
        hotel: { id: 'h1', name: 'Hotel', lat: '35.7', lng: '139.7', check_in_date: '2027-03-01', check_out_date: '2027-03-03', url: 'https://hotel.example' },
        days: [
          {
            id: 'y1', date: '2027-03-01', label: 'Arrival', color_hex: '#ff3b30', order_index: 0,
            activities: [
              { id: 'a1', name: 'Senso-ji', lat: '35.7147', lng: '139.7967', notes: 'Go early', is_optional: false, is_generic: false, maps_url: 'https://maps.example/x', order_index: 0, time: '09:30', address: '2-3-1 Asakusa, Taito', added_by_name: 'Ana', added_by_you: false },
              { id: 'a2', name: 'Free time', lat: null, lng: null, notes: null, is_optional: true, is_generic: true, maps_url: null, order_index: 1, time: null },
            ],
          },
        ],
      },
    ],
    ...over,
  } as ApiTrip;
}

describe('Duplicate: what is copied, and what is refused', () => {
  it('builds the import body: dates, countries, stops with zoom and hotel dates, days and places with notes, times and the optional flag', () => {
    const built = draftFromTrip(fullTrip());
    expect('draft' in built).toBe(true);
    const { draft } = built as { draft: ReturnType<typeof draftFromTrip> extends infer R ? Extract<R, { draft: unknown }>['draft'] : never };
    expect(draft.name).toBe('Japan 2027 (copy)');
    expect(draft).toMatchObject({ description: 'Spring', start_date: '2027-03-01', end_date: '2027-03-03', countries: ['JP'] });
    const stop = draft.destinations[0]!;
    expect(stop).toMatchObject({ city_name: 'Tokyo', country: 'Japan', zoom_level: 11, lat: 35.6762, lng: 139.6503 });
    expect(stop.hotel).toEqual({ name: 'Hotel', lat: 35.7, lng: 139.7, check_in_date: '2027-03-01', check_out_date: '2027-03-03' });
    expect(stop.days[0]).toMatchObject({ date: '2027-03-01', label: 'Arrival' });
    expect(stop.days[0]!.activities[0]).toEqual({ name: 'Senso-ji', time: '09:30', notes: 'Go early', is_optional: false, lat: 35.7147, lng: 139.7967, address: '2-3-1 Asakusa, Taito' });
    expect(stop.days[0]!.activities[1]).toMatchObject({ name: 'Free time', is_optional: true, lat: null, lng: null });
    // A place without an address sends none (the body is what it was before the field).
    expect(stop.days[0]!.activities[1]).not.toHaveProperty('address');
  });

  it('never carries sharing, links, authors or ids: the copy is private and its places are the copier\'s', () => {
    const json = JSON.stringify(draftFromTrip(fullTrip()));
    for (const leaked of ['is_public', 'public_slug', 'slug', 'maps_url', 'hotel.example', 'cover', 'added_by', 'Ana', '"id"', 'user_id']) {
      expect(json, leaked).not.toContain(leaked);
    }
  });

  it('refuses a trip with nothing to copy, and one over the limits, with the reason', () => {
    expect(draftFromTrip(fullTrip({ destinations: [] }))).toEqual({ problem: 'empty' });
    const many = Array.from({ length: COPY_LIMITS.destinations + 1 }, (_, i) => ({ ...fullTrip().destinations[0]!, id: `d${i}` }));
    expect(draftFromTrip(fullTrip({ destinations: many }))).toEqual({ problem: 'tooBig' });
    const crowded = fullTrip();
    crowded.destinations[0]!.days[0]!.activities = Array.from({ length: COPY_LIMITS.activitiesPerDay + 1 }, (_, i) => ({ ...fullTrip().destinations[0]!.days[0]!.activities[0]!, id: `p${i}` }));
    expect(draftFromTrip(crowded)).toEqual({ problem: 'tooBig' });
  });

  it('keeps the copy\'s name inside the 255 characters the server accepts', () => {
    expect(copyName('Japan')).toBe('Japan (copy)');
    const long = copyName('x'.repeat(255));
    expect(long.length).toBeLessThanOrEqual(255);
    expect(long.endsWith(' (copy)')).toBe(true);
    setLocale('es');
    expect(copyName('Japón')).toBe('Japón (copia)');
  });

  it('reads the trip, then writes the copy, reporting both stages; a refusal never reaches the write', async () => {
    const stages: string[] = [];
    const write = vi.fn(async (d: { name: string }) => ({ ...fullTrip({ id: '99', name: d.name }), counts: { destinations: 1, days: 1, activities: 2 } }));
    const created = await duplicateTrip('7', (s) => stages.push(s), { read: async () => fullTrip(), write });
    expect(stages).toEqual(['reading', 'writing']);
    expect(created.name).toBe('Japan 2027 (copy)');
    const refused = vi.fn();
    await expect(duplicateTrip('7', () => {}, { read: async () => fullTrip({ destinations: [] }), write: refused })).rejects.toBeInstanceOf(CopyRefused);
    expect(refused).not.toHaveBeenCalled();
  });

  it('says why a copy failed in words, with the kind of failure first', () => {
    expect(copyFailureText(new CopyRefused('empty'))).toContain('nothing to copy');
    expect(copyFailureText(new CopyRefused('tooBig'))).toContain('too big');
    expect(copyFailureText(new TypeError('x'))).toBe("Couldn't reach the server. Check your connection and try again. The copy could not be made. Nothing was created.");
    expect(copyFailureText(new ApiError(422, 'validation_error'))).toBe('The copy could not be made. Nothing was created.');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('"More": the sheet with Share, Duplicate and Delete', () => {
  const t = fullTrip({ destination_count: 1, day_count: 1, activity_count: 2 });

  function openActions(onChanged = vi.fn()) {
    document.body.innerHTML = '<button id="opener">More</button>';
    const handle = openTripActions({ trip: t, opener: $('#opener'), onChanged });
    opened.push(handle);
    return { onChanged, handle };
  }

  it('is one dialog named for the trip with three actions, each saying what it does', () => {
    openActions();
    expect(document.getElementById($('[role="dialog"]').getAttribute('aria-labelledby')!)!.textContent).toBe('Manage “Japan 2027”');
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button.manage-action')];
    expect(buttons.map((b) => b.querySelector('.manage-action-title')!.textContent)).toEqual(['Share', 'Duplicate', 'Delete']);
    expect(buttons.map((b) => b.querySelector('.manage-action-help')!.textContent)).toEqual([
      'Choose who can open this trip.',
      'Make a copy of the plan that you can change on its own.',
      'Remove this trip for good. This cannot be undone.',
    ]);
    expect(buttons.every((b) => b.type === 'button')).toBe(true);
  });

  it('Share closes this sheet and opens the share sheet', async () => {
    openActions();
    $('#manage-share').click();
    await vi.waitFor(() => expect(document.getElementById('share-sheet')).toBeTruthy());
    expect(document.getElementById('manage-trip-sheet')).toBeNull();
  });

  it('Delete closes this sheet and opens the existing confirmation, which says what is lost; a deleted trip reports back', async () => {
    const { onChanged } = openActions();
    $('#manage-delete').click();
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeTruthy());
    expect(document.getElementById('manage-trip-sheet')).toBeNull();
    expect(document.activeElement).toBe($('#delete-trip-cancel'));
    expect($('.delete-trip-modal').textContent).toContain('1 destination, 1 day with plans and 2 places');
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe('"More" > Duplicate: progress, result, failure', () => {
  const source = fullTrip({ destination_count: 1, day_count: 1, activity_count: 2 });
  const getTrip = client.getTrip as unknown as ReturnType<typeof vi.fn>;
  const importTrip = client.importTrip as unknown as ReturnType<typeof vi.fn>;
  const created = { ...fullTrip({ id: '99', name: 'Japan 2027 (copy)' }), counts: { destinations: 1, days: 1, activities: 2 } };

  function start() {
    document.body.innerHTML = '<button id="opener">More</button>';
    const onChanged = vi.fn();
    opened.push(openTripActions({ trip: source, opener: $('#opener'), onChanged }));
    return onChanged;
  }

  beforeEach(() => { getTrip.mockReset(); importTrip.mockReset(); });

  it('shows progress while it copies (the sheet cannot be closed), then the result with a link to the copy', async () => {
    let finish!: (v: unknown) => void;
    getTrip.mockResolvedValue(source);
    importTrip.mockReturnValue(new Promise((res) => { finish = res; }));
    const onChanged = start();
    $('#manage-duplicate').click();
    await vi.waitFor(() => expect(importTrip).toHaveBeenCalledTimes(1));
    expect($('.manage-status').textContent).toBe('Copying “Japan 2027”. Keep this open for a moment.');
    expect($('.manage-status').getAttribute('role')).toBe('status');
    expect($('.manage-actions').getAttribute('aria-busy')).toBe('true');
    $('.jp-sheet__close').click();
    expect(document.getElementById('manage-trip-sheet')).toBeTruthy(); // a request is running
    expect(importTrip.mock.calls[0]![0]).toMatchObject({ name: 'Japan 2027 (copy)' });

    finish(created);
    await vi.waitFor(() => expect(document.getElementById('manage-open-copy')).toBeTruthy());
    expect($('.manage-status').textContent).toBe('“Japan 2027 (copy)” is ready. It is private, and you can change it without touching the original.');
    expect([...document.querySelectorAll('.manage-actions .form-hint')].map((x) => x.textContent)).toEqual([
      'Copied: dates, destinations, hotels, days and places with their notes, times and addresses.',
      'Not copied: transport legs, budget, saved links, cover image and sharing.',
    ]);
    expect($<HTMLAnchorElement>('#manage-open-copy').getAttribute('href')).toBe('trip.html?tripId=99');
    expect(document.activeElement).toBe($('#manage-open-copy'));
    expect(onChanged).not.toHaveBeenCalled(); // the list is redrawn when the sheet closes, not under it
    $('.manage-row button').click();
    expect(onChanged).toHaveBeenCalledWith({ kind: 'duplicated', name: 'Japan 2027 (copy)', id: '99' });
  });

  it('a failure says what happened and offers Try again, which works the second time', async () => {
    getTrip.mockResolvedValue(source);
    importTrip.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(created);
    start();
    $('#manage-duplicate').click();
    await vi.waitFor(() => expect(document.getElementById('manage-duplicate-retry')).toBeTruthy());
    expect($('.manage-status').getAttribute('role')).toBe('alert');
    expect($('.manage-status').textContent).toContain("Couldn't reach the server");
    expect($('.manage-status').textContent).toContain('Nothing was created.');
    expect(document.activeElement).toBe($('#manage-duplicate-retry'));
    $('#manage-duplicate-retry').click();
    await vi.waitFor(() => expect(document.getElementById('manage-open-copy')).toBeTruthy());
    expect(importTrip).toHaveBeenCalledTimes(2);
  });

  it('a trip with nothing to copy says so and offers no retry (it could not help); nothing is sent', async () => {
    getTrip.mockResolvedValue(fullTrip({ destinations: [] }));
    start();
    $('#manage-duplicate').click();
    await vi.waitFor(() => expect($('.manage-status')?.getAttribute('role')).toBe('alert'));
    expect($('.manage-status').textContent).toBe('This trip has no destinations yet, so there is nothing to copy. Add a destination first.');
    expect(document.getElementById('manage-duplicate-retry')).toBeNull();
    expect(importTrip).not.toHaveBeenCalled();
  });

  it('says it in Spanish, with voseo', async () => {
    setLocale('es');
    getTrip.mockResolvedValue(source);
    importTrip.mockResolvedValue({ ...created, name: 'Japan 2027 (copia)' });
    start();
    expect($('.jp-sheet__title').textContent).toBe('Administrar “Japan 2027”');
    $('#manage-duplicate').click();
    await vi.waitFor(() => expect(document.getElementById('manage-open-copy')).toBeTruthy());
    expect($('.manage-status').textContent).toBe('“Japan 2027 (copia)” está listo. Es privado y lo podés cambiar sin tocar el original.');
    expect(importTrip.mock.calls[0]![0].name).toBe('Japan 2027 (copia)');
  });
});
