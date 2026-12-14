/**
 * The state machine behind "one question per screen". It knows which question is on screen, what was
 * answered, which follow-ups (`showIf`) became visible and how to go Back; it never touches the DOM.
 * The whole batch of questions came from ONE request: nothing here asks the network for anything.
 *
 * Rules:
 * - Questions are shown in order. A follow-up is shown only when the answer to the earlier question it
 *   points at includes its value.
 * - "Skip" leaves the question unanswered and moves on. Back returns to the question before, with its
 *   answer kept so it can be changed.
 * - Changing an answer that a follow-up depends on removes the follow-up's answer.
 */

import { sanitizeAnswers, type Answers, type Question } from './questions';

export interface CarouselPosition {
  /** 1-based number of the main question on screen (a follow-up carries the number of the question it follows). */
  n: number;
  /** Main questions in the batch. It never changes while the person answers, so the counter cannot jump from "1 of 4" to "5 of 5". */
  of: number;
  /** True for a follow-up (a question with `showIf`): it is shown as a part of its parent, not as one more question. */
  followUp: boolean;
}

export class QuestionCarousel {
  private answers: Answers = {};
  /** Ids shown before the current one, oldest first. */
  private readonly trail: string[] = [];
  private currentId: string | null;

  constructor(private readonly questions: readonly Question[]) {
    this.currentId = this.firstFrom(-1);
  }

  /** True when `q` should be shown given the answers so far. */
  private isVisible(q: Question): boolean {
    if (!q.showIf) return true;
    return (this.answers[q.showIf.id] ?? []).includes(q.showIf.value);
  }

  private firstFrom(index: number): string | null {
    for (let i = index + 1; i < this.questions.length; i++) {
      const q = this.questions[i]!;
      if (this.isVisible(q)) return q.id;
    }
    return null;
  }

  get current(): Question | null {
    return this.questions.find((q) => q.id === this.currentId) ?? null;
  }

  get finished(): boolean {
    return this.currentId === null;
  }

  get canGoBack(): boolean {
    return this.trail.length > 0;
  }

  get position(): CarouselPosition {
    const main = this.questions.filter((q) => !q.showIf);
    const of = Math.max(main.length, 1);
    let q: Question | null | undefined = this.current;
    const followUp = q?.showIf !== undefined;
    // A follow-up counts as the question it hangs from (walk up to the main one).
    for (let hops = 0; q?.showIf && hops < this.questions.length; hops++) {
      const parentId: string = q.showIf.id;
      q = this.questions.find((p) => p.id === parentId);
    }
    const at = q ? main.findIndex((m) => m.id === q!.id) : -1;
    return { n: at >= 0 ? at + 1 : of, of, followUp };
  }

  answerOf(id: string): string[] {
    return this.answers[id] ?? [];
  }

  /** Record the answer to the current question (cleaned to what the question allows); [] clears it. */
  answer(values: readonly string[]): void {
    const q = this.current;
    if (!q) return;
    const clean = sanitizeAnswers([q], { [q.id]: [...values] })[q.id] ?? [];
    if (clean.length > 0) this.answers[q.id] = clean;
    else delete this.answers[q.id];
    this.dropHiddenAnswers();
  }

  /** Move on with the current answer. */
  next(): void {
    this.advance();
  }

  /** Leave the current question unanswered and move on. */
  skip(): void {
    this.answer([]);
    this.advance();
  }

  back(): boolean {
    const prev = this.trail.pop();
    if (prev === undefined) return false;
    this.currentId = prev;
    return true;
  }

  /** FP-09: what to keep in the tab to come back to this question after a reload: every answer and the question on screen. */
  state(): { answers: Answers; current: string | null } {
    const answers: Answers = {};
    for (const [id, v] of Object.entries(this.answers)) answers[id] = [...v];
    return { answers, current: this.currentId };
  }

  /**
   * FP-09: the carousel as it was left: the kept answers (cleaned to what each question allows) and the question that was on
   * screen, reached the way the person reached it, so Back works as before. An unknown `current` ends on the last question.
   */
  static resume(questions: readonly Question[], answers: Answers, current: string | null): QuestionCarousel {
    const c = new QuestionCarousel(questions);
    c.answers = sanitizeAnswers([...questions], answers);
    c.dropHiddenAnswers();
    while (c.currentId !== null && c.currentId !== current) {
      const index = questions.findIndex((q) => q.id === c.currentId);
      const next = c.firstFrom(index);
      if (next === null) break; // `current` is not ahead: stay on the last question, never past it
      c.trail.push(c.currentId);
      c.currentId = next;
    }
    return c;
  }

  /** The answers given, for the preferences block. */
  result(): Answers {
    const out: Answers = {};
    for (const q of this.questions) if (this.isVisible(q) && this.answers[q.id]) out[q.id] = [...this.answers[q.id]!];
    return out;
  }

  private advance(): void {
    if (this.currentId === null) return;
    const index = this.questions.findIndex((q) => q.id === this.currentId);
    this.trail.push(this.currentId);
    this.currentId = this.firstFrom(index);
  }

  private dropHiddenAnswers(): void {
    for (const q of this.questions) if (!this.isVisible(q)) delete this.answers[q.id];
  }
}
