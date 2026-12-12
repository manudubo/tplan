// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { __setPlannerDeps, closeAiPlanner, openAiPlanner, resetAiPlanner } from '../src/pages/aiPlanner';
import { readSnapshot, RESUME_KEY, type PlannerSnapshot } from '../src/pages/aiPlannerResume';
import { clearAiKey } from '../src/modules/ai/keyStore';
import { QuestionCarousel } from '../src/modules/ai/carousel';
import type { TripDraft } from '../src/modules/ai/draft';
import { flush, outlineOf, pieceFor, router, stop, stopCityOf, streamOf, untilPane, visiblePane } from './helpers/aiStaged';

// FP-09 (rest): a reload while the questions are on screen, or while the stops are being drafted, no longer loses what was
// already paid for. The questions come back with their answers and position; the stops already drafted are not asked again.

const KEY = 'AIzaFAKE-resume-stages-1234567890abcdef';
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const ROUTE = outlineOf([stop('Tokyo', '2026-04-01', '2026-04-03'), stop('Kyoto', '2026-04-03', '2026-04-05')], 'Japan spring');
const QUESTIONS = {
  questions: [
    { id: 'who', text: 'Who is going?', type: 'single', options: ['Solo', 'Family'] },
    { id: 'pace', text: 'What pace?', type: 'single', options: ['Slow', 'Fast'] },
  ],
};

function fill(): void {
  byId<HTMLInputElement>('ai-key').value = KEY;
  byId<HTMLTextAreaElement>('ai-prompt').value = 'Food and temples';
  byId<HTMLInputElement>('ai-days').value = '5';
  byId<HTMLInputElement>('ai-start').value = '2026-04-01';
}
function use(r: ReturnType<typeof router>): void {
  __setPlannerDeps({ fetchImpl: r.fetch, importTrip: vi.fn(async (_d: TripDraft) => ({ id: 9 })), navigate: vi.fn(), retryDelaysMs: [] });
}
function reloadLike(): void {
  closeAiPlanner();
  clearAiKey();
}
const snapshot = (): PlannerSnapshot => JSON.parse(sessionStorage.getItem(RESUME_KEY)!) as PlannerSnapshot;
async function resumeWithKey(): Promise<void> {
  openAiPlanner();
  expect(byId('ai-resume').hidden).toBe(false);
  byId<HTMLInputElement>('ai-key').value = KEY;
  byId('ai-resume-go').click();
  await flush();
}

beforeEach(() => {
  document.body.innerHTML = '<div class="container"></div>';
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  resetAiPlanner();
  __setPlannerDeps({});
});

describe('the questions are kept in this tab', () => {
  it('with the answers and the question on screen, without asking the provider again', async () => {
    const first = router({ questions: () => streamOf(QUESTIONS), route: () => streamOf(ROUTE) });
    use(first);
    openAiPlanner();
    fill();
    byId<HTMLFormElement>('ai-setup-form').requestSubmit();
    await untilPane('questions');
    // The planner puts its own tastes question first; skip it.
    byId('ai-q-skip').click();
    await flush();
    expect(byId('ai-questions-title').textContent).toBe('Who is going?');
    byId<HTMLInputElement>('ai-questions-fields').querySelector<HTMLInputElement>('input[value="Family"]')!.click();
    byId<HTMLFormElement>('ai-questions-form').requestSubmit();
    await flush();
    expect(byId('ai-questions-title').textContent).toBe('What pace?');

    const raw = sessionStorage.getItem(RESUME_KEY)!;
    expect(raw).not.toContain(KEY);
    expect(snapshot()).toMatchObject({ stage: 'questions', answers: { who: ['Family'] }, current: 'pace' });
    expect(snapshot().questions!.map((q) => q.id)).toEqual(expect.arrayContaining(['who', 'pace']));

    reloadLike();
    const second = router({ route: () => streamOf(ROUTE) });
    use(second);
    openAiPlanner();
    expect(byId('ai-resume-text').textContent).toBe("Your answers to the planner's questions are still here. Resume them, or start over with a new request.");
    closeAiPlanner();
    await resumeWithKey();
    expect(visiblePane()).toBe('questions');
    expect(byId('ai-questions-title').textContent).toBe('What pace?');
    expect(second.of('questions')).toHaveLength(0);

    // Back reaches the first question with its answer kept.
    byId('ai-q-back').click();
    await flush();
    expect(byId('ai-questions-title').textContent).toBe('Who is going?');
    expect(byId('ai-questions-fields').querySelector<HTMLInputElement>('input[value="Family"]')!.checked).toBe(true);
  });

  it('a resumed carousel never goes past the last question and drops answers it does not allow', () => {
    const c = QuestionCarousel.resume(QUESTIONS.questions as never, { who: ['Nobody'], pace: ['Slow'] }, 'gone');
    expect(c.state()).toEqual({ answers: { pace: ['Slow'] }, current: 'pace' });
  });
});

describe('the stops being drafted are kept in this tab', () => {
  it('a reload keeps the stops already drafted and asks only for the rest', async () => {
    let release: (() => void) | null = null;
    const first = router({
      route: () => streamOf(ROUTE),
      'stop details': (c) =>
        stopCityOf(c) === 'Tokyo'
          ? streamOf(pieceFor(c))
          : new Promise<Response>((resolve) => {
              release = () => resolve(streamOf(pieceFor(c)));
            }),
    });
    use(first);
    openAiPlanner();
    fill();
    byId<HTMLFormElement>('ai-setup-form').requestSubmit();
    await untilPane('questions');
    if (visiblePane() === 'questions') byId('ai-q-skip-all').click();
    await untilPane('route');
    byId('ai-route-go').click();
    await flush();
    byId('ai-cities-skip-all').click();
    for (let i = 0; i < 10; i++) await flush();

    const kept = snapshot();
    expect(kept.stage).toBe('details');
    expect(kept.stops!.map((x) => x.status)).toEqual(['done', 'waiting']);
    expect(sessionStorage.getItem(RESUME_KEY)).not.toContain(KEY);
    expect(readSnapshot('')?.stage).toBe('details');

    reloadLike();
    expect(release).not.toBeNull();
    const second = router({ 'stop details': (c) => streamOf(pieceFor(c)) });
    use(second);
    openAiPlanner();
    expect(byId('ai-resume-text').textContent).toBe('The stops of Japan spring drafted so far (1 of 2) are still here. Resume, or start over with a new request.');
    closeAiPlanner();
    await resumeWithKey();
    await untilPane('preview');
    expect(visiblePane()).toBe('preview');
    expect(second.of('stop details').map(stopCityOf)).toEqual(expect.arrayContaining(['Kyoto']));
    expect(second.of('stop details').map(stopCityOf)).not.toContain('Tokyo');
    expect(second.of('route')).toHaveLength(0);
    const text = [...byId('ai-preview-body').querySelectorAll<HTMLInputElement>('input, textarea')].map((i) => i.value).join('|') + (byId('ai-preview-body').textContent ?? '');
    expect(text).toContain('Tokyo sight 2026-04-01');
    expect(text).toContain('Kyoto sight 2026-04-04');
  });
});
