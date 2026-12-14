// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { QuestionCarousel } from '../src/modules/ai/carousel';
import { preferencesBlock, validateQuestions, withTastesQuestion, type Question } from '../src/modules/ai/questions';
import { TASTES } from '../src/modules/ai/tastes';

// The "one question per screen" state machine and the adaptive follow-up (showIf) it understands.

const QS: Question[] = [
  { id: 'who', text: 'Who is travelling?', type: 'single', options: ['Solo', 'Family'] },
  { id: 'kids', text: 'How old are the children?', type: 'single', options: ['Under 5', 'Over 5'], showIf: { id: 'who', value: 'Family' } },
  { id: 'must', text: 'Anything you must see?', type: 'text', options: [] },
];

describe('QuestionCarousel', () => {
  it('shows one question at a time in order and counts them', () => {
    const c = new QuestionCarousel(QS);
    expect(c.current?.id).toBe('who');
    expect(c.position).toEqual({ n: 1, of: 2, followUp: false }); // a follow-up is never counted as one more question
    c.answer(['Solo']);
    c.next();
    expect(c.current?.id).toBe('must');
    expect(c.position).toEqual({ n: 2, of: 2, followUp: false });
    c.next();
    expect(c.finished).toBe(true);
  });

  it('an answer that unlocks a follow-up inserts it right after, with no extra request', () => {
    const c = new QuestionCarousel(QS);
    c.answer(['Family']);
    c.next();
    expect(c.current?.id).toBe('kids');
    expect(c.position).toEqual({ n: 1, of: 2, followUp: true }); // same number, same total: the counter never jumps
  });

  it('skip leaves the question unanswered; back returns with the answer kept', () => {
    const c = new QuestionCarousel(QS);
    c.answer(['Family']);
    c.next();
    c.skip();
    expect(c.current?.id).toBe('must');
    expect(c.back()).toBe(true);
    expect(c.current?.id).toBe('kids');
    expect(c.back()).toBe(true);
    expect(c.answerOf('who')).toEqual(['Family']);
    expect(c.back()).toBe(false);
    expect(c.canGoBack).toBe(false);
  });

  it('changing the answer a follow-up depends on drops the follow-up answer', () => {
    const c = new QuestionCarousel(QS);
    c.answer(['Family']);
    c.next();
    c.answer(['Over 5']);
    c.next();
    c.back();
    c.back();
    c.answer(['Solo']);
    c.next();
    expect(c.current?.id).toBe('must');
    expect(c.result()).toEqual({ who: ['Solo'] });
  });

  it('keeps only what the question allows (listed labels, one for single)', () => {
    const c = new QuestionCarousel(QS);
    c.answer(['Solo', 'Family', 'Hacker <b>']);
    expect(c.answerOf('who')).toEqual(['Solo']);
  });

  it('an empty list of questions is finished at once', () => {
    expect(new QuestionCarousel([]).finished).toBe(true);
  });
});

describe('follow-up questions in the schema', () => {
  it('keeps a showIf that points at an earlier question and one of its options, and drops any other', () => {
    const r = validateQuestions({
      questions: [
        { id: 'who', text: 'Who?', type: 'single', options: ['Solo', 'Family'] },
        { id: 'a', text: 'A?', type: 'single', options: ['x', 'y'], showIf: { id: 'who', value: 'Family' } },
        { id: 'b', text: 'B?', type: 'single', options: ['x', 'y'], showIf: { id: 'later', value: 'Family' } },
        { id: 'c', text: 'C?', type: 'single', options: ['x', 'y'], showIf: { id: 'who', value: 'Nope' } },
      ],
    });
    expect(r.ok && r.questions.map((q) => q.showIf ?? null)).toEqual([null, { id: 'who', value: 'Family' }, null, null]);
  });
});

describe('the app-owned tastes question', () => {
  it('goes first with the fixed chips and replaces a model question that asks the same', () => {
    const out = withTastesQuestion([{ id: 'likes', text: 'What do you like most?', type: 'multi', options: ['Food', 'Temples'] }, QS[0]!]);
    expect(out.map((q) => q.id)).toEqual(['tastes', 'who']);
    expect(out[0]!.options).toEqual([...TASTES]);
  });

  it('its answer reaches the preferences block with all seven chips allowed', () => {
    const qs = withTastesQuestion([]);
    const block = preferencesBlock(qs, { tastes: [...TASTES] });
    expect(block).toContain(TASTES.join('; '));
  });
});
