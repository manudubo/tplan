/**
 * Card pieces of the "Plan with AI" dialog: one question per screen (general questions), and the two
 * per-city mini questions (tastes, hotel). Pages/aiPlanner.ts holds the flow; modules/ai/carousel.ts and
 * modules/ai/cityPlan.ts hold the state.
 *
 * Everything that came from a model reaches the page through textContent / value only. A chosen chip is
 * shown by its mark (a check mark where several can be chosen, a filled square where one can) and a heavier border as
 * well as by colour, and read out by the input itself.
 */

import { lazyMessages, t } from '@/i18n';
import { QUESTION_LIMITS, type Question } from '@/modules/ai/questions';
import type { HotelOption } from '@/modules/ai/hotelSuggest';
import { NO_PREFERENCE, TASTES, TASTES_QUESTION_ID, tasteLabel } from '@/modules/ai/tastes';
import { el } from './aiPlannerView';
import { buildTech, setTech } from './aiPlannerTech';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 24x24 check mark, stroke = currentColor. Decorative: the input carries the state for assistive tech. */
export function checkIcon(): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ai-check-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const [k, v] of Object.entries({ fill: 'none', stroke: 'currentColor', 'stroke-width': '2.5', 'stroke-linecap': 'square', 'stroke-linejoin': 'miter' })) svg.setAttribute(k, v);
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M5 12.5l4.5 4.5L19 7.5');
  svg.append(path);
  return svg;
}

/**
 * 24x24 mark of a single choice (UX-17): a filled square inside the frame, not the check mark of a multiple choice, so a
 * radio chip does not promise that several can be picked. Square, like every corner of the app. Decorative, as checkIcon.
 */
export function radioIcon(): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ai-check-icon ai-radio-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('stroke', 'none');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M7 7h10v10H7z');
  svg.append(path);
  return svg;
}

export interface ChipOptions {
  /** Shared by the group (radio name / checkbox name). */
  name: string;
  multi: boolean;
  options: readonly string[];
  selected: readonly string[];
  /** Id of the element that names the group. */
  labelledBy: string;
  /** What a chip says, when that is not its value (the tastes are English words in the prompt and translated on screen). */
  labelOf?: (value: string) => string;
  /** Multi only: a chip that clears the rest ("No preference"). It is never an answer. */
  none?: string;
  onChange?: () => void;
}

/** Chips built on real radios / checkboxes, so arrow keys, Space and screen readers work natively. */
export function chipGroup(o: ChipOptions): HTMLElement {
  const group = el('div', { class: 'ai-chips', role: o.multi ? 'group' : 'radiogroup', 'aria-labelledby': o.labelledBy });
  const make = (label: string, i: number, isNone: boolean): HTMLElement => {
    const input = el('input', { type: o.multi ? 'checkbox' : 'radio', id: `${o.name}-${i}`, name: o.name, value: label, class: 'ai-chip-input' });
    if (isNone) input.dataset['none'] = 'true';
    input.checked = o.selected.includes(label);
    return el('label', { class: 'ai-chip', for: input.id }, input, o.multi ? checkIcon() : radioIcon(), el('span', {}, isNone ? tasteLabel(label) : (o.labelOf?.(label) ?? label)));
  };
  o.options.forEach((label, i) => group.append(make(label, i, false)));
  if (o.multi && o.none) group.append(make(o.none, o.options.length, true));
  group.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    if (o.multi && t.type === 'checkbox') {
      const inputs = Array.from(group.querySelectorAll<HTMLInputElement>('input'));
      // "No preference" and a real choice exclude each other.
      if (t.checked) {
        const tNone = t.dataset['none'] === 'true';
        for (const i of inputs) if (i !== t && (tNone || i.dataset['none'] === 'true')) i.checked = false;
      }
    }
    o.onChange?.();
  });
  return group;
}

/** The labels checked in a chip group, without the "No preference" chip. */
export function readChips(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll<HTMLInputElement>('input.ai-chip-input:checked'))
    .filter((i) => i.dataset['none'] !== 'true')
    .map((i) => i.value);
}

// ---------------------------------------------------------------------------
// General questions: one per screen
// ---------------------------------------------------------------------------

export function buildQuestionsPane(): HTMLElement {
  return el(
    'section',
    { 'data-pane': 'questions', hidden: true },
    el('p', { class: 'ai-step', id: 'ai-questions-step' }),
    el('div', { class: 'ai-meter', 'aria-hidden': 'true' }, el('span', { id: 'ai-questions-meter' })),
    el('h2', { tabindex: '-1', 'data-heading': true, id: 'ai-questions-title', class: 'ai-question' }, t('ai.questions.title')),
    el('p', { class: 'ai-hint', id: 'ai-questions-intro' }, t('ai.questions.intro')),
    el('p', { class: 'sr-only', id: 'ai-questions-status', role: 'status', 'aria-live': 'polite' }),
    el(
      'form',
      { id: 'ai-questions-form', novalidate: true, 'aria-describedby': 'ai-questions-intro' },
      el('div', { id: 'ai-questions-fields', class: 'ai-card' }),
      el(
        'div',
        { class: 'form-actions ai-actions' },
        el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-q-back' }, t('common.back')),
        el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-q-skip' }, t('ai.questions.skip')),
        el('button', { type: 'submit', class: 'btn btn-primary', id: 'ai-q-continue' }, t('ai.questions.next')),
      ),
    ),
    el('div', { class: 'ai-links' }, el('button', { type: 'button', class: 'btn-link', id: 'ai-q-skip-all' }, t('ai.questions.skipAll'))),
  );
}

/** Put one question on screen. The pane heading is the question; the controls go in `container`. */
export function renderQuestionCard(container: HTMLElement, q: Question, selected: readonly string[]): void {
  const name = `ai-q-${q.id}`;
  if (q.type === 'text') {
    const input = el('input', { type: 'text', class: 'input', id: `${name}-text`, name, maxlength: String(QUESTION_LIMITS.answer), autocomplete: 'off', enterkeyhint: 'next', 'aria-labelledby': 'ai-questions-title', 'data-q': q.id });
    input.value = selected[0] ?? '';
    container.replaceChildren(input);
    return;
  }
  const none = q.type === 'multi' ? NO_PREFERENCE : undefined;
  const labelOf = q.id === TASTES_QUESTION_ID ? tasteLabel : undefined;
  container.replaceChildren(chipGroup({ name, multi: q.type === 'multi', options: q.options, selected, labelledBy: 'ai-questions-title', none, labelOf }));
}

/** What the person gave for the question on screen. */
export function readQuestionCard(container: HTMLElement, q: Question): string[] {
  if (q.type === 'text') {
    const v = container.querySelector<HTMLInputElement>('input[type="text"]')?.value.trim() ?? '';
    return v ? [v] : [];
  }
  return readChips(container);
}

// ---------------------------------------------------------------------------
// Per-city mini questions
// ---------------------------------------------------------------------------

export function buildCitiesPane(): HTMLElement {
  return el(
    'section',
    { 'data-pane': 'cities', hidden: true },
    el('p', { class: 'ai-step', id: 'ai-cities-step' }),
    el('div', { class: 'ai-meter', 'aria-hidden': 'true' }, el('span', { id: 'ai-cities-meter' })),
    el('h2', { tabindex: '-1', 'data-heading': true, id: 'ai-cities-title', class: 'ai-question' }, t('ai.cities.title')),
    el('p', { class: 'sr-only', id: 'ai-cities-status', role: 'status', 'aria-live': 'polite' }),
    el(
      'form',
      { id: 'ai-cities-form', novalidate: true },
      el('div', { id: 'ai-cities-card', class: 'ai-card' }),
      el('p', { class: 'field-error', id: 'ai-cities-error', role: 'alert', hidden: true }),
      // Above the sticky action bar, never behind it: the bar overlaps whatever follows the form.
      el('p', { class: 'ai-hint ai-bg', id: 'ai-cities-bg', role: 'status' }),
      el(
        'div',
        { class: 'form-actions ai-actions' },
        el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-cities-skip' }, t('ai.cities.skip')),
        el('button', { type: 'submit', class: 'btn btn-primary', id: 'ai-cities-next' }, t('ai.cities.next')),
      ),
    ),
    el(
      'div',
      { class: 'ai-links' },
      el('button', { type: 'button', class: 'btn-link', id: 'ai-cities-skip-all' }, t('ai.cities.skipAll')),
      el('button', { type: 'button', class: 'btn-link', id: 'ai-cities-cancel' }, t('common.cancel')),
    ),
  );
}

/** Step (A): "What do you want more of in <city>?" with the fixed chips and "No preference". */
export function renderTastesCard(card: HTMLElement, selected: readonly string[]): void {
  card.replaceChildren(chipGroup({ name: 'ai-tastes', multi: true, options: TASTES, selected, labelledBy: 'ai-cities-title', none: NO_PREFERENCE, labelOf: tasteLabel }));
}

export type HotelMode = 'have' | 'suggest' | 'later';
export const HOTEL_MODE_LABEL = lazyMessages<HotelMode>({ have: 'ai.hotel.have', suggest: 'ai.hotel.suggest', later: 'ai.hotel.later' });

export function renderHotelChoice(card: HTMLElement, mode: HotelMode | null, typed: string, onMode: (m: HotelMode) => void): void {
  const modes: HotelMode[] = ['have', 'suggest', 'later'];
  const group = chipGroup({ name: 'ai-hotel-mode', multi: false, options: modes.map((m) => HOTEL_MODE_LABEL[m]), selected: mode ? [HOTEL_MODE_LABEL[mode]] : [], labelledBy: 'ai-cities-title' });
  const name = el('input', { type: 'text', class: 'input', id: 'ai-hotel-name', name: 'ai-hotel-name', maxlength: '120', autocomplete: 'off', enterkeyhint: 'done', 'aria-label': t('ai.hotel.name') });
  name.value = typed;
  const nameBox = el('div', { class: 'ai-reveal', id: 'ai-hotel-name-box', hidden: mode !== 'have' }, el('label', { for: 'ai-hotel-name' }, t('ai.hotel.name')), name);
  const sync = (): void => {
    const picked = readChips(group)[0];
    const m = modes.find((x) => HOTEL_MODE_LABEL[x] === picked) ?? null;
    nameBox.toggleAttribute('hidden', m !== 'have');
    if (m) onMode(m);
    if (m === 'have') name.focus();
  };
  group.addEventListener('change', sync);
  card.replaceChildren(group, nameBox);
}

/** Three skeleton rows with a subtle shimmer while the mini request runs. */
export function renderHotelLoading(card: HTMLElement): void {
  card.replaceChildren(
    el('p', { class: 'ai-hint' }, t('ai.hotel.looking')),
    el('div', { class: 'ai-skeletons', 'aria-hidden': 'true' }, el('span', { class: 'ai-skeleton' }), el('span', { class: 'ai-skeleton' }), el('span', { class: 'ai-skeleton' })),
  );
}

export function renderHotelFailure(card: HTMLElement, reason: string, onRetry: () => void, onBack: () => void, tech = ''): void {
  const retry = el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-hotel-retry' }, t('common.tryAgain'));
  retry.addEventListener('click', onRetry);
  const back = el('button', { type: 'button', class: 'btn-link', id: 'ai-hotel-back' }, t('ai.hotel.backToChoices'));
  back.addEventListener('click', onBack);
  card.replaceChildren(el('p', { class: 'ai-stop-error', role: 'alert' }, t('ai.hotel.failed', { reason })), el('div', { class: 'ai-actions-inline' }, retry, back), buildTech('ai-hotel'));
  // The copyable "Technical details" of the run, hidden when nothing was recorded.
  setTech('ai-hotel', tech);
}

/** Three selectable cards. Each says it is an AI suggestion to verify and links to a free Google Maps search. */
export function renderHotelOptions(card: HTMLElement, options: readonly HotelOption[], onPick: (o: HotelOption) => void, onBack: () => void): void {
  const list = el('ul', { class: 'ai-options', 'aria-labelledby': 'ai-cities-title' });
  options.forEach((opt, i) => {
    const input = el('input', { type: 'radio', id: `ai-hotel-opt-${i}`, name: 'ai-hotel-option', value: String(i), class: 'ai-chip-input' });
    input.addEventListener('change', () => onPick(opt));
    const link = opt.mapsUrl ? el('a', { href: opt.mapsUrl, target: '_blank', rel: 'noopener noreferrer', class: 'ai-check', 'aria-label': t('ai.hotel.checkMapsFor', { name: opt.name }) }, t('ai.hotel.checkMaps')) : null;
    list.append(
      el(
        'li',
        { class: 'ai-option' },
        el(
          'label',
          { for: input.id, class: 'ai-option-main' },
          input,
          radioIcon(),
          el('span', { class: 'ai-option-name' }, opt.name),
          opt.why ? el('span', { class: 'ai-option-why' }, opt.why) : null,
          el('span', { class: 'ai-option-meta' }, opt.area ? t('ai.hotel.areaPrefix', { area: opt.area }) : '', el('span', { class: 'ai-tag' }, t('ai.hotel.disclaimer'))),
        ),
        link,
      ),
    );
  });
  const back = el('button', { type: 'button', class: 'btn-link', id: 'ai-hotel-back' }, t('ai.hotel.backToChoices'));
  back.addEventListener('click', onBack);
  card.replaceChildren(list, back);
}
