// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { __setPlannerDeps, closeAiPlanner, describeError, describeSaveError, isAiPlannerOpen, openAiPlanner, resetAiPlanner } from '../src/pages/aiPlanner';
import { AI_PROVIDERS, providerById } from '../src/data/aiProviders';
import { AiProviderError } from '../src/modules/ai/providers';
import { getAiKey } from '../src/modules/ai/keyStore';
import type { TripDraft } from '../src/modules/ai/draft';
import { errorOf, flush, router, streamOf, visiblePane } from './helpers/aiStaged';

// AI-BYOK-01: the dialog end to end with a fake provider. Nothing here talks to a real provider.

const KEY = 'AIzaFAKE-planner-key-1234567890';

const xssTrip = {
  name: '<img src=x onerror="window.__pwned=1">Kansai',
  description: '<script>window.__pwned=2</script>Temples',
  destinations: [
    {
      city_name: 'Kyoto <b>x</b>',
      country: 'Japan',
      lat: 35.0116,
      lng: 135.7681,
      hotel: { name: '<svg onload=alert(1)>Inn', lat: 35.01, lng: 135.76 },
      days: [
        {
          date: '2026-04-01',
          label: '<i>Day one</i>',
          activities: [
            { name: 'Fushimi Inari', time: '08:00', lat: 34.9671, lng: 135.7727, notes: '<a href="javascript:alert(1)">tip</a>' },
            { name: '<iframe src="javascript:alert(2)"></iframe>Far place', lat: 48.8584, lng: 2.2945 },
          ],
        },
        { date: '2026-04-02', activities: [{ name: 'Bamboo grove' }] },
      ],
    },
  ],
};

/** The staged provider for xssTrip: questions are not available (skipped), then the route, then the one stop. */
function xssRouter() {
  const d = xssTrip.destinations[0]!;
  return router({
    'route': () =>
      streamOf({
        name: xssTrip.name,
        description: xssTrip.description,
        countries: ['JP'],
        stops: [{ city_name: d.city_name, country: d.country, start_date: '2026-04-01', end_date: '2026-04-02', lat: d.lat, lng: d.lng }],
      }),
    'stop details': () => streamOf({ hotel: d.hotel, days: d.days }),
  });
}

const q = <T extends HTMLElement>(sel: string): T => document.querySelector<T>(sel)!;
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function fill(over: { key?: string; prompt?: string; days?: string; start?: string } = {}): void {
  byId<HTMLInputElement>('ai-key').value = over.key ?? KEY;
  byId<HTMLTextAreaElement>('ai-prompt').value = over.prompt ?? 'Temples and food';
  byId<HTMLInputElement>('ai-days').value = over.days ?? '2';
  byId<HTMLInputElement>('ai-start').value = over.start ?? '2026-04-01';
}

/** Submit the form and click through the checkpoint: skip questions, accept the route, wait for the stops. */
async function generate(): Promise<void> {
  byId<HTMLFormElement>('ai-setup-form').requestSubmit();
  for (let i = 0; i < 80; i++) {
    await flush();
    const pane = visiblePane();
    if (pane === 'questions') byId('ai-q-skip-all').click();
    else if (pane === 'cities') byId('ai-cities-skip-all').click();
    else if (pane === 'route') byId('ai-route-go').click();
    else if (pane === 'preview' || pane === 'error' || pane === 'setup') return;
  }
}

let navigate: Mock<(url: string) => void>;
let importTrip: Mock<(draft: TripDraft) => Promise<{ id: number }>>;

beforeEach(() => {
  document.body.innerHTML = '<div class="container"><button id="opener">New</button></div>';
  (window as unknown as { __pwned?: number }).__pwned = undefined;
  navigate = vi.fn();
  importTrip = vi.fn(async (_d: TripDraft) => ({ id: 42 }));
  __setPlannerDeps({ fetchImpl: xssRouter().fetch, importTrip, navigate });
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  resetAiPlanner();
  __setPlannerDeps({});
});

describe('the form', () => {
  it('is an accessible modal dialog with the page behind it inert', () => {
    openAiPlanner();
    const dlg = q('[role="dialog"]');
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    expect(dlg.getAttribute('aria-labelledby')).toBe('ai-title');
    expect(byId('ai-title').textContent).toBe('Plan with AI');
    expect(q('.container').hasAttribute('inert')).toBe(true);
    closeAiPlanner();
    expect(q('.container').hasAttribute('inert')).toBe(false);
    expect(isAiPlannerOpen()).toBe(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('the key field is a password field that browsers are told not to remember', () => {
    openAiPlanner();
    const key = byId<HTMLInputElement>('ai-key');
    expect(key.type).toBe('password');
    expect(key.getAttribute('autocomplete')).toBe('off');
    expect(key.getAttribute('spellcheck')).toBe('false');
    expect(key.name).not.toMatch(/^(password|pass|pwd)$/i);
  });

  it('every control has a visible label and a place for its error', () => {
    openAiPlanner();
    for (const id of ['ai-provider', 'ai-key', 'ai-model', 'ai-prompt', 'ai-start', 'ai-days']) {
      const label = document.querySelector(`label[for="${id}"]`);
      expect(label?.textContent?.trim(), id).toBeTruthy();
      expect(byId(id).getAttribute('aria-describedby'), id).toContain(`${id}-error`);
      expect(byId(`${id}-error`).getAttribute('role')).toBe('alert');
    }
  });

  it('lists exactly the registered providers and links to the provider key page', () => {
    openAiPlanner();
    const values = [...byId<HTMLSelectElement>('ai-provider').options].map((o) => o.value);
    expect(values).toEqual(AI_PROVIDERS.map((p) => p.id));
    expect(q('#ai-key-note a').getAttribute('href')).toBe(AI_PROVIDERS[0]!.keyPageUrl);
    expect(q('#ai-key-note a').getAttribute('rel')).toContain('noopener');
    byId<HTMLSelectElement>('ai-provider').value = 'openrouter';
    byId('ai-provider').dispatchEvent(new Event('change'));
    expect(q('#ai-key-note a').getAttribute('href')).toBe(providerById('openrouter')!.keyPageUrl);
  });

  it('says plainly where the key goes and does not claim it is free or zero-knowledge', () => {
    openAiPlanner();
    const text = q('.ai-privacy').textContent!;
    expect(text).toContain('never to TPlan');
    expect(document.body.textContent).not.toMatch(/zero-knowledge|free of charge|unlimited/i);
  });

  it('refuses an incomplete form with field errors, no network call', async () => {
    openAiPlanner();
    const f = vi.fn();
    __setPlannerDeps({ fetchImpl: f as unknown as typeof fetch, importTrip, navigate, retryDelaysMs: [] });
    byId<HTMLInputElement>('ai-key').value = '';
    byId<HTMLTextAreaElement>('ai-prompt').value = '  ';
    byId<HTMLInputElement>('ai-days').value = '0';
    byId<HTMLInputElement>('ai-start').value = '';
    await generate();
    expect(f).not.toHaveBeenCalled();
    expect(visiblePane()).toBe('setup');
    for (const id of ['ai-key', 'ai-prompt', 'ai-days', 'ai-start']) {
      expect(byId(id).getAttribute('aria-invalid'), id).toBe('true');
      expect(byId(`${id}-error`).hidden, id).toBe(false);
      expect(byId(`${id}-error`).textContent, id).not.toBe('');
    }
    expect(document.activeElement).toBe(byId('ai-key'));
  });
});

describe('the key', () => {
  it('lives in memory only: not in any storage, the URL, or the request body', async () => {
    const r = xssRouter();
    __setPlannerDeps({ fetchImpl: r.fetch, importTrip, navigate, retryDelaysMs: [] });
    openAiPlanner();
    fill();
    await generate();
    expect(getAiKey()).toBe(KEY);
    expect(r.calls.map((c) => c.task)).toEqual(['questions', 'route', 'stop details']);
    for (const store of [localStorage, sessionStorage]) expect(JSON.stringify(Object.entries(store))).not.toContain(KEY);
    expect(document.cookie).not.toContain(KEY);
    for (const c of r.calls) {
      expect(c.url).not.toContain(KEY);
      expect(c.body).not.toContain(KEY);
      // The key is in the one header the provider reads, and nowhere in our own API calls.
      expect(c.headers['x-goog-api-key']).toBe(KEY);
    }
    await save();
    expect(JSON.stringify(importTrip.mock.calls)).not.toContain(KEY);
  });

  it('sign-out path forgets it', () => {
    openAiPlanner();
    fill();
    resetAiPlanner();
    expect(getAiKey()).toBe('');
  });
});

describe('preview of untrusted model output', () => {
  async function previewed(): Promise<void> {
    openAiPlanner();
    fill();
    await generate();
    expect(visiblePane()).toBe('preview');
  }

  it('never turns model text into elements or scripts', async () => {
    await previewed();
    const overlay = q('#ai-planner-overlay');
    expect(overlay.querySelector('img, script, iframe, svg:not(.ai-check-icon), b, i')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    expect(byId<HTMLInputElement>('ai-trip-name').value).toContain('<img src=x');
    expect(overlay.textContent).toContain('Day one');
    for (const a of overlay.querySelectorAll('a')) {
      expect(a.getAttribute('href')).toMatch(/^https:\/\/(?:www\.google\.com\/maps\/search\/|aistudio\.google\.com\/)/);
      expect(a.getAttribute('href')).not.toMatch(/javascript:/i);
    }
    // No attribute on any element carries an event handler.
    for (const node of overlay.querySelectorAll('*')) {
      for (const attr of node.getAttributeNames()) expect(attr.startsWith('on'), `${node.tagName} ${attr}`).toBe(false);
    }
  });

  it('marks every place Unverified with a link to check it, and says what was changed', async () => {
    await previewed();
    const acts = [...document.querySelectorAll('.ai-act')];
    expect(acts).toHaveLength(3);
    for (const a of acts) {
      expect(a.textContent).toContain('Unverified');
      expect(a.querySelector('a.ai-check')?.getAttribute('href')).toContain('https://www.google.com/maps/search/');
    }
    // The 8000 km away place lost its coordinates and says so in words.
    expect(acts[1]!.textContent).toContain('No location');
    expect(q('.ai-warning-box').textContent).toMatch(/km from the stop/);
    expect(q('.ai-disclaimer').textContent).toContain('Nothing is saved until');
  });

  it('shows counts, and removing an activity, a day or a destination updates them', async () => {
    await previewed();
    expect(byId('ai-counts').textContent).toContain('1 destination, 2 days, 3 activities');
    q<HTMLButtonElement>('.ai-act .ai-remove').click();
    expect(byId('ai-counts').textContent).toContain('2 activities');
    q<HTMLButtonElement>('.ai-day .ai-remove').click();
    expect(byId('ai-counts').textContent).toContain('1 day');
    q<HTMLButtonElement>('#ai-preview-body .ai-dest-head .ai-remove').click();
    expect(byId('ai-counts').textContent).toContain('0 destinations');
    expect(document.activeElement).toBe(byId('ai-preview-title'));
  });

  it('remove buttons say what they remove', async () => {
    await previewed();
    expect(q('.ai-act .ai-remove').getAttribute('aria-label')).toBe('Remove Fushimi Inari');
  });

  it('discard asks first, then returns to the form', async () => {
    await previewed();
    byId('ai-discard').click();
    expect(byId('ai-discard-confirm').hidden).toBe(false);
    byId('ai-discard-no').click();
    expect(visiblePane()).toBe('preview');
    byId('ai-discard').click();
    byId('ai-discard-yes').click();
    expect(visiblePane()).toBe('setup');
    expect(importTrip).not.toHaveBeenCalled();
  });
});

async function save(): Promise<void> {
  byId('ai-save').click();
  await flush();
}

describe('saving', () => {
  async function previewed(): Promise<void> {
    openAiPlanner();
    fill();
    await generate();
  }

  it('sends the edited, re-checked draft once and goes to the editor', async () => {
    await previewed();
    const name = byId<HTMLInputElement>('ai-trip-name');
    name.value = '  My Kansai trip ';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const act = q<HTMLInputElement>('input[data-act="0.0.1"]');
    act.value = 'Renamed place';
    act.dispatchEvent(new Event('input', { bubbles: true }));
    await save();
    expect(importTrip).toHaveBeenCalledTimes(1);
    const sent = importTrip.mock.calls[0]![0] as TripDraft;
    expect(sent.name).toBe('My Kansai trip');
    expect(sent.destinations[0]!.days[0]!.activities[1]!.name).toBe('Renamed place');
    expect('is_public' in sent).toBe(false);
    expect(navigate).toHaveBeenCalledWith('trip-edit.html?tripId=42');
    // The button is locked while the request runs and stays locked after success (we are navigating away).
    expect(byId<HTMLButtonElement>('ai-save').disabled).toBe(true);
  });

  it('a second press while saving does nothing', async () => {
    let release!: () => void;
    importTrip.mockImplementation(() => new Promise((res) => { release = () => res({ id: 7 }); }));
    await previewed();
    byId('ai-save').click();
    byId('ai-save').click();
    await flush();
    expect(importTrip).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('a failed save keeps the draft and says why', async () => {
    importTrip.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 422, issues: [{ path: 'destinations.0.days.0.date', code: 'after_destination', message: 'date is after the destination end' }] }));
    await previewed();
    await save();
    expect(visiblePane()).toBe('preview');
    expect(byId('ai-save-error').hidden).toBe(false);
    expect(byId('ai-save-error').textContent).toContain('This day is after its city ends'); // by code, not the server text (FP-15)
    expect(byId<HTMLButtonElement>('ai-save').disabled).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    await save();
    expect(importTrip).toHaveBeenCalledTimes(2);
  });

  it('refuses to save with every destination removed, or an unnamed activity', async () => {
    await previewed();
    const act = q<HTMLInputElement>('input[data-act="0.0.0"]');
    act.value = '   ';
    act.dispatchEvent(new Event('input', { bubbles: true }));
    await save();
    expect(byId('ai-save-error').textContent).toContain('has no name');
    expect(importTrip).not.toHaveBeenCalled();
    q<HTMLButtonElement>('#ai-preview-body .ai-dest-head .ai-remove').click();
    await save();
    expect(byId('ai-save-error').textContent).toContain('at least one destination');
    expect(importTrip).not.toHaveBeenCalled();
  });

  it('describeSaveError tells the honest story for each status', () => {
    expect(describeSaveError({ status: 429 })).toContain('Wait a while');
    expect(describeSaveError({ status: 413 })).toContain('too large');
    expect(describeSaveError(new TypeError('x'))).toContain('Could not reach TPlan');
    expect(describeSaveError({ status: 500 })).toContain('could not be saved');
  });
});

describe('failures', () => {
  it('a provider 429 is shown as the provider said it, with its wait time', async () => {
    const f = vi.fn(async () => errorOf(429, 'You exceeded your current quota, please check your plan.', { 'Retry-After': '30' }));
    __setPlannerDeps({ fetchImpl: f as unknown as typeof fetch, importTrip, navigate, retryDelaysMs: [] });
    openAiPlanner();
    fill();
    await generate();
    expect(visiblePane()).toBe('error');
    expect(byId('ai-error-title').textContent).toContain('limiting your requests');
    expect(byId('ai-error-detail').textContent).toBe('You exceeded your current quota, please check your plan.');
    expect(byId('ai-error-hint').textContent).toContain('about 30 seconds');
    expect(byId('ai-error-hint').textContent).toContain('TPlan adds none');
    expect(document.activeElement).toBe(byId('ai-error-title'));
    // Questions (skipped) and the route were asked; Retry asks the route again without asking the questions again.
    expect(f).toHaveBeenCalledTimes(2);
    byId('ai-retry').click();
    await flush();
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('an answer that is not a usable trip lists the reasons and saves nothing', async () => {
    __setPlannerDeps({ fetchImpl: router({ route: () => streamOf({ name: 'x', stops: [{ city_name: 'A', country: 'B', start_date: '2027-01-01', end_date: '2027-01-02' }] }) }).fetch, importTrip, navigate });
    openAiPlanner();
    fill();
    await generate();
    expect(visiblePane()).toBe('error');
    expect(byId('ai-error-list').textContent).toMatch(/ends after the trip|leave the range you asked for/);
    expect(importTrip).not.toHaveBeenCalled();
  });

  it('cancelling while waiting returns to the form without an error', async () => {
    __setPlannerDeps({
      fetchImpl: vi.fn((_u: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => init!.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))) as unknown as typeof fetch,
      importTrip,
      navigate,
    });
    openAiPlanner();
    fill();
    byId<HTMLFormElement>('ai-setup-form').requestSubmit();
    await flush();
    expect(visiblePane()).toBe('working');
    expect(q('[data-pane="working"]').getAttribute('aria-busy')).toBe('true');
    expect(byId('ai-working-text').getAttribute('role')).toBe('status');
    byId('ai-stop').click();
    await flush();
    expect(visiblePane()).toBe('setup');
  });

  it('Escape cancels a request in flight; it never closes a preview', async () => {
    __setPlannerDeps({
      fetchImpl: vi.fn((_u: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => init!.signal!.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))) as unknown as typeof fetch,
      importTrip,
      navigate,
    });
    openAiPlanner();
    fill();
    byId<HTMLFormElement>('ai-setup-form').requestSubmit();
    await flush();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flush();
    expect(visiblePane()).toBe('setup');

    __setPlannerDeps({ fetchImpl: xssRouter().fetch, importTrip, navigate });
    await generate();
    expect(visiblePane()).toBe('preview');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(isAiPlannerOpen()).toBe(true);
  });

  it('describeError covers every kind without leaking more than the provider said', () => {
    const p = providerById('openai')!;
    const kinds = ['auth', 'rate_limit', 'server', 'network', 'timeout', 'blocked', 'truncated', 'too_large', 'bad_response'] as const;
    for (const k of kinds) {
      const t = describeError(new AiProviderError(k, 'provider text', 400), p);
      expect(t.title, k).not.toBe('');
      expect(t.hint, k).not.toBe('');
    }
    expect(describeError(new Error('boom'), p).title).toBe('Something went wrong');
  });
});
