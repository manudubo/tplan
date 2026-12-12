// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { __setPlannerDeps, openAiPlanner, resetAiPlanner } from '../src/pages/aiPlanner';
import { flush, outlineOf, pieceFor, router, stop, streamOf, untilPane, visiblePane } from './helpers/aiStaged';

// FP-02: an error that is not a provider error (a bug, an object the page cannot handle) is a failure of its
// stage on screen, with "Try again" and the details to copy. Nothing stays on a spinner, and no promise is left
// rejected with nobody handling it.

const KEY = 'AIzaFAKE-unexpected-key-1234567890';
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const q = <T extends HTMLElement>(sel: string): T => document.querySelector<T>(sel)!;
const qa = <T extends HTMLElement>(sel: string): T[] => [...document.querySelectorAll<T>(sel)];
const ROUTE = outlineOf([stop('Tokyo', '2026-04-01', '2026-04-04'), stop('Kyoto', '2026-04-04', '2026-04-08')], 'Japan');
const HOTELS = { options: [{ name: 'Hotel Alpha', why: 'By the station', area: 'Shinjuku' }, { name: 'Hotel Beta', why: 'Quiet street', area: 'Asakusa' }, { name: 'Hotel Gamma', why: 'Good value', area: 'Ueno' }] };

/** An answer object the provider code cannot read: touching it throws a plain TypeError (with the key in it). */
const broken = (): Response =>
  ({
    get status(): number {
      throw new TypeError(`cannot read the answer for ${KEY}`);
    },
  }) as unknown as Response;

let rejections: unknown[] = [];
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};

function fill(): void {
  byId<HTMLInputElement>('ai-key').value = KEY;
  byId<HTMLTextAreaElement>('ai-prompt').value = 'Food and temples';
  byId<HTMLInputElement>('ai-days').value = '8';
  byId<HTMLInputElement>('ai-start').value = '2026-04-01';
}
async function start(r: ReturnType<typeof router>): Promise<void> {
  __setPlannerDeps({ fetchImpl: r.fetch, importTrip: vi.fn(), navigate: vi.fn(), retryDelaysMs: [] });
  openAiPlanner();
  fill();
  byId<HTMLFormElement>('ai-setup-form').requestSubmit();
  await flush();
}
const click = async (id: string): Promise<void> => {
  byId(id).click();
  await flush();
};

beforeEach(() => {
  document.body.innerHTML = '<div class="container"></div>';
  localStorage.clear();
  sessionStorage.clear();
  rejections = [];
  process.on('unhandledRejection', onRejection);
});
afterEach(() => {
  process.off('unhandledRejection', onRejection);
  resetAiPlanner();
  __setPlannerDeps({});
  vi.restoreAllMocks();
});

describe('questions stage', () => {
  it('a plain TypeError shows the error pane with Try again and the details; Try again asks the questions again', async () => {
    const r = router({
      questions: (_c, n) => (n === 1 ? broken() : streamOf({ questions: [{ id: 'who', text: 'Who is going?', type: 'single', options: ['Solo', 'Family'] }] })),
      route: () => streamOf(ROUTE),
    });
    await start(r);
    await untilPane('error');
    await flush();
    expect(visiblePane()).toBe('error');
    expect(byId('ai-error-title').textContent).toBe('Something went wrong');
    expect(byId('ai-retry').hasAttribute('hidden')).toBe(false);
    expect(byId('ai-working-text').closest('[data-pane]')!.hasAttribute('hidden')).toBe(true);
    const tech = byId('ai-error-tech-text').textContent!;
    expect(byId('ai-error-tech').hasAttribute('hidden')).toBe(false);
    expect(tech).toContain('Stage: questions');
    expect(tech).toContain('Error in this page: TypeError: cannot read the answer for [key]');
    expect(tech).not.toContain(KEY);
    expect(r.of('route')).toHaveLength(0);
    expect(rejections).toEqual([]);

    await click('ai-retry');
    await untilPane('questions');
    expect(r.of('questions')).toHaveLength(2);
    expect(visiblePane()).toBe('questions');
    expect(rejections).toEqual([]);
  });
});

describe('route stage', () => {
  it('a plain TypeError shows the error pane with Try again and the details to copy', async () => {
    const r = router({ route: () => broken() });
    await start(r);
    await untilPane('error');
    expect(visiblePane()).toBe('error');
    expect(byId('ai-retry').hasAttribute('hidden')).toBe(false);
    const tech = byId('ai-error-tech-text').textContent!;
    expect(tech).toContain('Stage: route');
    expect(tech).toContain('TypeError');
    expect(tech).not.toContain(KEY);
    expect(rejections).toEqual([]);
  });
});

describe('hotel suggestions', () => {
  it('a plain TypeError leaves no spinner: the card says so, Try again works, and Next comes back', async () => {
    const r = router({
      route: () => streamOf(ROUTE),
      'stop details': (c) => streamOf(pieceFor(c)),
      'hotel suggestions': (_c, n) => (n === 1 ? broken() : streamOf(HOTELS)),
    });
    await start(r);
    await untilPane('route');
    await click('ai-route-go');
    expect(visiblePane()).toBe('cities');
    await click('ai-cities-skip'); // Tokyo tastes -> Tokyo hotel card
    q<HTMLInputElement>('#ai-cities-card input[value="Suggest 3"]').click();
    await click('ai-cities-next');
    await flush();

    expect(q('#ai-cities-card [role="alert"]').textContent).toBe('Could not get suggestions: something went wrong in this page.');
    expect(document.querySelector('#ai-cities-card .ai-skeletons')).toBeNull();
    expect(byId('ai-hotel-retry')).not.toBeNull();
    expect(byId('ai-hotel-tech').hasAttribute('hidden')).toBe(false);
    expect(byId('ai-hotel-tech-text').textContent).toContain('Stage: hotel suggestions');
    expect(byId('ai-hotel-tech-text').textContent).not.toContain(KEY);
    expect(rejections).toEqual([]);

    // Back to choices: the card is a normal choice again and Next is enabled (no loading flag left behind).
    await click('ai-hotel-back');
    expect(qa('#ai-cities-card input[name="ai-hotel-mode"]')).toHaveLength(3);
    expect(byId<HTMLButtonElement>('ai-cities-next').disabled).toBe(false);

    // Suggest 3 again: the second request works and an option can be used.
    q<HTMLInputElement>('#ai-cities-card input[value="Suggest 3"]').click();
    await click('ai-cities-next');
    await flush();
    expect(qa('.ai-option')).toHaveLength(3);
    q<HTMLInputElement>('#ai-hotel-opt-0').click();
    expect(byId<HTMLButtonElement>('ai-cities-next').disabled).toBe(false);
    await click('ai-cities-next');
    expect(byId('ai-cities-title').textContent).toBe('What do you want more of in Kyoto?');
    expect(rejections).toEqual([]);
  });

  it('Try again on the failed card asks again and shows the options', async () => {
    const r = router({
      route: () => streamOf(ROUTE),
      'stop details': (c) => streamOf(pieceFor(c)),
      'hotel suggestions': (_c, n) => (n === 1 ? broken() : streamOf(HOTELS)),
    });
    await start(r);
    await untilPane('route');
    await click('ai-route-go');
    await click('ai-cities-skip');
    q<HTMLInputElement>('#ai-cities-card input[value="Suggest 3"]').click();
    await click('ai-cities-next');
    await flush();
    await click('ai-hotel-retry');
    await flush();
    expect(r.of('hotel suggestions')).toHaveLength(2);
    expect(qa('.ai-option')).toHaveLength(3);
    expect(rejections).toEqual([]);
  });
});
