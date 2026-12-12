// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { __setPlannerDeps, closeAiPlanner, isAiPlannerOpen, openAiPlanner, resetAiPlanner } from '../src/pages/aiPlanner';
import { clearSnapshot, readSnapshot, RESUME_KEY, RESUME_MAX_AGE_MS, writeSnapshot, type PlannerSnapshot } from '../src/pages/aiPlannerResume';
import { clearAiKey } from '../src/modules/ai/keyStore';
import { clearUserStorage } from '../src/auth/clientState';
import type { TripDraft } from '../src/modules/ai/draft';
import { flush, outlineOf, pieceFor, router, stop, streamOf, untilPane, visiblePane } from './helpers/aiStaged';

// FP-09: the route and the draft are kept in this tab (never the key), offered again when the dialog opens,
// dropped when the trip is saved or discarded; the system Back steps inside the dialog as Escape does.

const KEY = 'AIzaFAKE-resume-key-1234567890abcdef';
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const ROUTE = outlineOf([stop('Tokyo', '2026-04-01', '2026-04-04'), stop('Kyoto', '2026-04-04', '2026-04-08')], 'Japan spring');

let importTrip: Mock<(draft: TripDraft) => Promise<{ id: number }>>;
let navigate: Mock<(url: string) => void>;

function fill(key = KEY): void {
  byId<HTMLInputElement>('ai-key').value = key;
  byId<HTMLTextAreaElement>('ai-prompt').value = 'Food and temples';
  byId<HTMLInputElement>('ai-days').value = '8';
  byId<HTMLInputElement>('ai-start').value = '2026-04-01';
}
function setup(): ReturnType<typeof router> {
  const r = router({ route: () => streamOf(ROUTE), 'stop details': (c) => streamOf(pieceFor(c)) });
  __setPlannerDeps({ fetchImpl: r.fetch, importTrip, navigate, retryDelaysMs: [] });
  return r;
}
async function toRoute(): Promise<ReturnType<typeof router>> {
  const r = setup();
  openAiPlanner();
  fill();
  byId<HTMLFormElement>('ai-setup-form').requestSubmit();
  await untilPane('route');
  expect(visiblePane()).toBe('route');
  return r;
}
async function toPreview(): Promise<ReturnType<typeof router>> {
  const r = await toRoute();
  byId('ai-route-go').click();
  await flush();
  byId('ai-cities-skip-all').click();
  await untilPane('preview');
  expect(visiblePane()).toBe('preview');
  return r;
}
/** Close as a reload would leave it: the dialog gone and the key out of memory. */
function reloadLike(): void {
  closeAiPlanner();
  clearAiKey();
}
const stored = (): string => JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)]);
/** History steps in jsdom land two timer turns later. */
async function settleHistory(): Promise<void> {
  for (let i = 0; i < 4; i++) await flush();
}
const marked = (): boolean => (history.state as Record<string, unknown> | null)?.['aiPlanner'] === true;

beforeEach(() => {
  document.body.innerHTML = '<div class="container"></div>';
  localStorage.clear();
  sessionStorage.clear();
  importTrip = vi.fn(async (_d: TripDraft) => ({ id: 9 }));
  navigate = vi.fn();
});
afterEach(async () => {
  resetAiPlanner();
  __setPlannerDeps({});
  await settleHistory();
});

describe('the route is kept in this tab', () => {
  it('is stored when it arrives, without the key, and offered again with the request restored', async () => {
    await toRoute();
    const raw = sessionStorage.getItem(RESUME_KEY)!;
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw)).toMatchObject({ v: 1, stage: 'route', provider: 'gemini', outline: { name: 'Japan spring' } });
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain('AIza');
    expect(stored()).not.toContain(KEY);

    reloadLike();
    openAiPlanner();
    expect(visiblePane()).toBe('setup');
    expect(byId('ai-resume').hidden).toBe(false);
    expect(byId('ai-resume-text').textContent).toBe('The route for Japan spring is still here. Resume it, or start over with a new request.');
    expect(byId('ai-resume').getAttribute('role')).toBe('group');

    // The key is not kept: resuming a route asks for it first.
    byId('ai-resume-go').click();
    await flush();
    expect(visiblePane()).toBe('setup');
    expect(byId('ai-key-error').hidden).toBe(false);

    byId<HTMLInputElement>('ai-key').value = KEY;
    byId('ai-resume-go').click();
    await untilPane('route');
    expect(visiblePane()).toBe('route');
    expect([...document.querySelectorAll('#ai-route-list li')].length).toBeGreaterThanOrEqual(2);
    expect(byId('ai-route-list').textContent).toContain('Kyoto');
    expect(byId<HTMLTextAreaElement>('ai-prompt').value).toBe('Food and temples');
    expect(byId<HTMLInputElement>('ai-days').value).toBe('8');

    // The resumed route goes on as before.
    byId('ai-route-go').click();
    await flush();
    expect(visiblePane()).toBe('cities');
  });

  it('edits to the route are kept', async () => {
    await toRoute();
    const remove = document.querySelector<HTMLButtonElement>('#ai-route-list .ai-remove')!;
    remove.click();
    await flush();
    const snap = JSON.parse(sessionStorage.getItem(RESUME_KEY)!) as PlannerSnapshot;
    expect(snap.outline!.stops.map((x) => x.city_name)).toEqual(['Kyoto']);
    expect(snap.original!.stops).toHaveLength(2);
    expect(sessionStorage.getItem(RESUME_KEY)).not.toContain(KEY);
  });

  it('Start over drops it and hides the offer; a new Plan my trip replaces it', async () => {
    await toRoute();
    reloadLike();
    openAiPlanner();
    expect(byId('ai-resume').hidden).toBe(false);
    byId('ai-resume-drop').click();
    expect(byId('ai-resume').hidden).toBe(true);
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
    expect(document.activeElement).toBe(byId('ai-title'));
  });
});

describe('the draft is kept in this tab', () => {
  it('with the edits, offered again, and dropped once the trip is saved', async () => {
    await toPreview();
    const name = document.querySelector<HTMLInputElement>('#ai-preview-body input[data-trip="name"]')!;
    name.value = 'My edited trip';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const raw = sessionStorage.getItem(RESUME_KEY)!;
    expect(JSON.parse(raw)).toMatchObject({ stage: 'preview', draft: { name: 'My edited trip' } });
    expect(raw).not.toContain(KEY);
    expect(stored()).not.toContain(KEY);

    reloadLike();
    openAiPlanner();
    expect(byId('ai-resume-text').textContent).toBe('The draft of My edited trip is still here. Resume it, or start over with a new request.');
    // A draft needs no key: saving goes to our server only.
    byId('ai-resume-go').click();
    await untilPane('preview');
    expect(visiblePane()).toBe('preview');
    expect(document.querySelector<HTMLInputElement>('#ai-preview-body input[data-trip="name"]')!.value).toBe('My edited trip');

    byId('ai-save').click();
    await flush();
    expect(importTrip).toHaveBeenCalledTimes(1);
    expect(importTrip.mock.calls[0]![0].name).toBe('My edited trip');
    expect(navigate).toHaveBeenCalledWith('trip-edit.html?tripId=9');
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it('Discard drops it', async () => {
    await toPreview();
    expect(sessionStorage.getItem(RESUME_KEY)).not.toBeNull();
    byId('ai-discard').click();
    byId('ai-discard-yes').click();
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
    expect(byId('ai-resume').hidden).toBe(true);
  });

  it('sign-out (reset) drops it', async () => {
    await toPreview();
    resetAiPlanner();
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it('clearUserStorage (sign-out, account deletion) drops it even with the dialog closed', async () => {
    await toPreview();
    closeAiPlanner();
    expect(sessionStorage.getItem(RESUME_KEY)).not.toBeNull();
    clearUserStorage();
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
  });
});

describe('what is read back', () => {
  const snap = (over: Partial<PlannerSnapshot> = {}): PlannerSnapshot => ({
    v: 1,
    stage: 'route',
    savedAt: Date.now(),
    account: '',
    provider: 'gemini',
    model: '',
    request: { prompt: 'x', days: 3, style: 'balanced', startDate: '2026-04-01' },
    window: { start: '2026-04-01', end: '2026-04-03' },
    preferences: '',
    globalTastes: [],
    express: false,
    original: ROUTE,
    outline: ROUTE,
    adjustments: 0,
    draft: null,
    warnings: [],
    ...over,
  });

  it('a valid snapshot of this account comes back', () => {
    writeSnapshot(snap());
    expect(readSnapshot('')?.outline?.name).toBe('Japan spring');
  });

  it('an old one, another account, another version or garbage is dropped', () => {
    for (const bad of [snap({ savedAt: Date.now() - RESUME_MAX_AGE_MS - 1 }), snap({ account: 'someone-else' }), { ...snap(), v: 2 }, snap({ outline: null })]) {
      sessionStorage.setItem(RESUME_KEY, JSON.stringify(bad));
      expect(readSnapshot('')).toBeNull();
      expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
    }
    sessionStorage.setItem(RESUME_KEY, '{not json');
    expect(readSnapshot('')).toBeNull();
    clearSnapshot();
  });

  it('a blocked storage is not an error', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(() => writeSnapshot(snap())).not.toThrow();
    vi.restoreAllMocks();
  });
});

describe('the system Back steps inside the dialog', () => {
  it('opening adds one history entry; Back at the route goes to the request (as Escape), Back again closes', async () => {
    await toRoute();
    expect(marked()).toBe(true);
    history.back();
    await settleHistory();
    expect(isAiPlannerOpen()).toBe(true);
    expect(visiblePane()).toBe('setup');
    // The route is still offered after an accidental Back.
    expect(byId('ai-resume').hidden).toBe(false);
    expect(marked()).toBe(true);

    history.back();
    await settleHistory();
    expect(isAiPlannerOpen()).toBe(false);
    expect(marked()).toBe(false);
  });

  it('Back at the draft asks before discarding and keeps the draft', async () => {
    await toPreview();
    history.back();
    await settleHistory();
    expect(isAiPlannerOpen()).toBe(true);
    expect(visiblePane()).toBe('preview');
    expect(byId('ai-discard-confirm').hidden).toBe(false);
    expect(document.activeElement).toBe(byId('ai-discard-no'));
    expect(sessionStorage.getItem(RESUME_KEY)).not.toBeNull();
    expect(marked()).toBe(true);
  });

  it('closing with Cancel takes the entry off again', async () => {
    setup();
    openAiPlanner();
    expect(marked()).toBe(true);
    byId('ai-cancel').click();
    await settleHistory();
    expect(isAiPlannerOpen()).toBe(false);
    expect(marked()).toBe(false);
  });
});
