/**
 * "Plan with AI": draft a trip with the person's own AI provider key, check it, let them edit it, and
 * only then save it (docs/design/AI-ITINERARY-BYOK.md, design A).
 *
 * Flow: setup form -> working (cancellable) -> preview (edit / discard) -> save -> trip editor.
 * Nothing reaches our server before the person presses "Save as new trip", and then it is the checked
 * draft only (POST /api/trips/import). The key stays in this tab's memory (modules/ai/keyStore.ts).
 * The route and the draft, never the key, are kept in this tab's sessionStorage so a reload or a stray Back
 * does not lose them (aiPlannerResume.ts); the dialog holds one history entry so the system Back steps
 * inside it as Escape does (FP-09).
 *
 * Loaded on demand from dashboard.ts when "Plan with AI" is pressed.
 */

import '@/styles/ai-planner.css';
import '@/i18n/areas/ai';
import { formatList, lazyMessages, locale, plural, t, type MessageKey } from '@/i18n';
import { saveErrorText } from '@/modules/serverIssues';
import { AI_PROVIDERS, providerById, type AiProvider, type AiProviderId } from '@/data/aiProviders';
import { engageModalFocus, type ModalFocusHandle } from '@/modules/modalFocus';
import { clearAiKey, getAiKey, setAiKey } from '@/modules/ai/keyStore';
import { detectProvider, forgetRememberedKey, loadRememberedKey, maskKey, rememberKey } from '@/modules/ai/rememberedKey';
import { isAiRememberEnabled } from '@/modules/aiRememberFlag';
import { getUserInfo } from '@/auth/keycloak';
import { cleanText, cleanNotes, validateDraft, type DraftWarning, type DraftWindow, type TripDraft } from '@/modules/ai/draft';
import { carryNotes, MAX_ADJUSTMENTS, removeStop, routeChanged, setStopDates, setStopNote } from '@/modules/ai/routeEdit';
import { MAX_ROUTE_NOTE_CHARS, requestOutline, type Outline } from '@/modules/ai/outline';
import { preferencesBlock, requestQuestions, withTastesQuestion, type Question } from '@/modules/ai/questions';
import { QuestionCarousel } from '@/modules/ai/carousel';
import { CityPlan } from '@/modules/ai/cityPlan';
import { requestHotelOptions, type HotelOption } from '@/modules/ai/hotelSuggest';
import { TASTES_QUESTION_ID } from '@/modules/ai/tastes';
import { withStageTransition } from '@/modules/motion';
import { initViewportKeyboard } from '@/modules/viewportKeyboard';
import { StagedSession, type StagedEvent, type StopSeed } from '@/modules/ai/staged';
import type { DelayFn } from '@/modules/ai/scheduler';
import { daysBetween, toIsoDate } from '@/modules/dates';
import { listModels, pickAlternativeModel, pickDefaultModel, type ModelChoice } from '@/modules/ai/models';
import {
  endDateOf,
  MAX_PROMPT_CHARS,
  MAX_REQUEST_DAYS,
  TRIP_STYLES,
  validateRequest,
  type PlanRequest,
  type RequestProblem,
  type TripStyle,
} from '@/modules/ai/prompt';
import { AiProviderError, isTransient, scrubSecrets, setDiagnosticsSink, type FallbackInfo, type RetryInfo } from '@/modules/ai/providers';
import { describeStageModels, stageModels, type StageModels } from '@/modules/ai/modelPolicy';
import { isSlowRightNow, testConnection } from '@/modules/ai/connectionTest';
import { formatDiagnostics, type CallDiagnostics } from '@/modules/ai/diagnostics';
import { buildTech, renderTestResult, setTech } from './aiPlannerTech';
import { el, field, renderPreview, setFieldError } from './aiPlannerView';
import { buildBuildingPane, buildRoutePane, renderBuildList, renderRoute, updateBuildStop } from './aiPlannerStages';
import {
  buildCitiesPane,
  buildQuestionsPane,
  chipGroup,
  readChips,
  readQuestionCard,
  renderHotelChoice,
  renderHotelFailure,
  renderHotelLoading,
  renderHotelOptions,
  renderQuestionCard,
  renderTastesCard,
  type HotelMode,
} from './aiPlannerCards';
import { clearSnapshot, readSnapshot, writeSnapshot, type PlannerSnapshot } from './aiPlannerResume';

/** Seams for tests; production uses fetch, the API client and a real navigation. */
export interface PlannerDeps {
  fetchImpl?: typeof fetch;
  importTrip?: (draft: TripDraft) => Promise<{ id: number | string }>;
  navigate?: (url: string) => void;
  /** Test seam: pauses before each automatic retry of an overloaded provider. */
  retryDelaysMs?: readonly number[];
  /** Test seam: the pause used when the provider rate-limits the stop requests. */
  delay?: DelayFn;
}

let deps: PlannerDeps = {};
export function __setPlannerDeps(next: PlannerDeps): void {
  deps = next;
}

type Pane = 'setup' | 'working' | 'questions' | 'route' | 'cities' | 'building' | 'error' | 'preview';

interface State {
  root: HTMLElement;
  focus: ModalFocusHandle;
  pane: Pane;
  run: Run | null;
  draft: TripDraft | null;
  warnings: DraftWarning[];
  window: DraftWindow | null;
  saving: boolean;
  /** Model of the last generation that failed, so "Try another model" can avoid it. */
  failedModel: string;
  /** The model list loaded from the provider ([] when not loaded). */
  models: ModelChoice[];
  /** Set by "Try another model" when a fast-stage model failed: used for questions and route from then on. */
  shortOverride: string | null;
  testAbort: AbortController | null;
  /** Models seen slow to start in this session (a connection test or a stalled request). */
  slow: Set<string>;
  /** The failure on screen is the questions stage's: "Try again" asks the questions again instead of going straight to the route. */
  retryQuestions: boolean;
}

const DAY_CHOICES = [3, 5, 7, 10, 14] as const;
const PACE_LABEL = lazyMessages<TripStyle>({ relaxed: 'ai.pace.relaxed', balanced: 'ai.pace.balanced', packed: 'ai.pace.packed' });
const COST_NOTE: Record<AiProviderId, MessageKey> = { gemini: 'ai.cost.gemini', openai: 'ai.cost.openai', openrouter: 'ai.cost.openrouter' };
const dayLabel = (n: number): string => plural('common.days', n);

/** Above this many days the form warns that the answer takes longer. */
export const LONG_TRIP_DAYS = 10;

let state: State | null = null;

const PANES: Pane[] = ['setup', 'working', 'questions', 'route', 'cities', 'building', 'error', 'preview'];

function paneEl(name: Pane): HTMLElement {
  return state!.root.querySelector<HTMLElement>(`[data-pane="${name}"]`)!;
}

function show(name: Pane, focusId?: string): void {
  if (!state) return;
  state.pane = name;
  if (name === 'setup') refreshResume();
  const root = state.root;
  // The swap may run on the next frame inside a View Transition; focus moves to the new heading once it is visible.
  withStageTransition(() => {
    for (const p of PANES) {
      const node = root.querySelector<HTMLElement>(`[data-pane="${p}"]`);
      if (!node) continue;
      if (p === name) node.removeAttribute('hidden');
      else node.setAttribute('hidden', '');
    }
    (focusId ? document.getElementById(focusId) : root.querySelector<HTMLElement>(`[data-pane="${name}"] [data-heading]`))?.focus();
  });
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface ErrorText {
  title: string;
  detail: string;
  hint: string;
}

/** What to tell the person about a failed provider call. A provider 429 is shown as it is. */
export function describeError(err: unknown, provider: AiProvider): ErrorText {
  const name = provider.label;
  if (!(err instanceof AiProviderError)) {
    return { title: t('ai.failure.generic.title'), detail: '', hint: t('ai.failure.generic.hint') };
  }
  switch (err.kind) {
    case 'rate_limit':
      return {
        title: t('ai.failure.rateLimit.title', { provider: name }),
        detail: err.message,
        hint: [err.retryAfterS !== undefined ? plural('ai.failure.rateLimit.waitFor', err.retryAfterS) : t('ai.failure.rateLimit.wait'), t('ai.failure.rateLimit.account')].join(' '),
      };
    case 'model_unavailable':
      return { title: t('ai.failure.model.title'), detail: err.message, hint: t('ai.failure.model.hint', { provider: name }) };
    case 'auth':
      return { title: t('ai.failure.auth.title', { provider: name }), detail: err.message, hint: isAiRememberEnabled() ? t('ai.failure.auth.hintKey') : t('ai.failure.auth.hint') };
    case 'network':
      if (isAiRememberEnabled() && typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { title: t('ai.failure.offline.title'), detail: '', hint: t('ai.failure.offline.hint', { provider: name }) };
      }
      return { title: t('ai.failure.network.title'), detail: '', hint: t('ai.failure.network.hint') };
    case 'timeout':
      return { title: t('ai.failure.timeout.title'), detail: err.message, hint: t('ai.failure.timeout.hint') };
    case 'server':
      return { title: t('ai.failure.server.title', { provider: name }), detail: err.message, hint: t('ai.failure.server.hint') };
    case 'blocked':
      return { title: t('ai.failure.blocked.title'), detail: err.message, hint: t('ai.failure.blocked.hint') };
    case 'truncated':
      return { title: t('ai.failure.truncated.title'), detail: err.message, hint: t('ai.failure.truncated.hint') };
    case 'too_large':
      return { title: t('ai.failure.tooLarge.title'), detail: '', hint: t('ai.failure.tooLarge.hint') };
    default:
      return { title: t('ai.failure.unexpected.title'), detail: err.message, hint: t('ai.failure.unexpected.hint') };
  }
}

/** Plain text for a failed save: the planner's sentences around the shared 422 translation (FP-15). */
export function describeSaveError(err: unknown): string {
  return saveErrorText(err, {
    invalid: (first) => t('ai.save.error.invalid', { first }),
    invalidPlain: t('ai.save.error.invalidPlain'),
    status: { 413: t('ai.save.error.tooLarge'), 429: t('ai.save.error.tooMany') },
    network: t('ai.save.error.network'),
    other: t('ai.save.error.other'),
  }, 1);
}

// ---------------------------------------------------------------------------
// Building the dialog
// ---------------------------------------------------------------------------

/** The person's local calendar day (FP-16): toISOString() gave the UTC day, a day ahead in the evening west of Greenwich. */
function todayIso(): string {
  return toIsoDate(new Date());
}

/** The signed-in account's id (the key the remembered AI key is filed under), '' when there is none. */
function accountId(): string {
  return getUserInfo()?.id ?? '';
}

/** Today (local) plus 30 days: the first day the short form starts with (WP-17); the person can change it under "More options". */
function defaultStart(): string {
  return endDateOf(todayIso(), 31);
}

function formatStart(iso: string): string {
  try {
    return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));
  } catch {
    return iso;
  }
}

/** Handles of the key block of the short form (WP-17), set by buildSetup; null with the switch off or before the dialog opens. */
let keyUi: { showSaved(saved: boolean): void; say(text: string): void } | null = null;

/** After a successful "Generate": keep the key on this device when the person asked for it (the checkbox exists only with an account). */
function persistKeyIfAsked(provider: AiProvider, key: string): void {
  const box = document.getElementById('ai-remember') as HTMLInputElement | null;
  if (!keyUi || !box?.checked) return;
  if (rememberKey(accountId(), provider.id, key)) {
    keyUi.showSaved(true);
    keyUi.say(t('ai.remember.saved'));
  } else {
    keyUi.say(t('ai.remember.blocked'));
  }
}

function buildSetup(): HTMLElement {
  const mobile = isAiRememberEnabled();
  const saved = mobile ? loadRememberedKey(accountId()) : null;
  const provider = el('select', { name: 'ai-provider' });
  for (const p of AI_PROVIDERS) provider.append(el('option', { value: p.id }, p.label));
  if (saved) provider.value = saved.provider;

  const key = el('input', {
    type: 'password',
    name: 'ai-provider-secret',
    autocomplete: 'off',
    autocapitalize: 'off',
    autocorrect: 'off',
    spellcheck: 'false',
    enterkeyhint: 'next',
    'data-lpignore': 'true',
    'data-1p-ignore': 'true',
    'data-form-type': 'other',
  });
  if (saved) setAiKey(saved.key);
  key.value = getAiKey();

  const model = el('input', { type: 'text', name: 'ai-model', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'next', maxlength: '100' });
  const loadBtn = el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-load-models' }, t('ai.models.load'));
  const modelList = el('select', { name: 'ai-model-list' });
  const modelListGroup = field({ id: 'ai-model-list', label: t('ai.models.listLabel'), control: modelList, hint: t('ai.models.listHint') });
  modelListGroup.setAttribute('hidden', '');
  const modelStatus = el('p', { class: 'ai-hint', id: 'ai-model-status', role: 'status' });
  const testBtn = el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-test-connection' }, t('ai.models.test'));
  const testResult = el('div', { class: 'ai-test-result', id: 'ai-test-result', role: 'status', 'aria-live': 'polite' });
  const modelPlan = el('p', { class: 'ai-hint', id: 'ai-model-plan' });
  const prompt = el('textarea', { name: 'ai-prompt', rows: '3', enterkeyhint: 'enter', autocapitalize: 'sentences', maxlength: String(MAX_PROMPT_CHARS + 500) });
  prompt.setAttribute('placeholder', t('ai.setup.promptPlaceholder'));
  const start = el('input', { type: 'date', name: 'ai-start', autocomplete: 'off', min: todayIso() });
  if (mobile) start.value = defaultStart();
  const startNote = el('p', { class: 'ai-hint', id: 'ai-start-note' });
  const syncStartNote = (): void => {
    startNote.textContent = start.value ? t('ai.setup.startNote', { date: formatStart(start.value) }) : t('ai.setup.startNoteNone');
  };
  start.addEventListener('input', syncStartNote);
  start.addEventListener('change', syncStartNote);
  syncStartNote();
  const days = el('input', { type: 'number', name: 'ai-days', min: '1', max: String(MAX_REQUEST_DAYS), step: '1', inputmode: 'numeric', enterkeyhint: 'done', autocomplete: 'off' });
  days.value = '5';
  const dayChips = chipGroup({
    name: 'ai-days-chip',
    multi: false,
    options: DAY_CHOICES.map(dayLabel),
    selected: [dayLabel(5)],
    labelledBy: 'ai-days-chips-label',
    onChange: () => {
      const picked = readChips(dayChips)[0];
      if (picked) days.value = String(parseInt(picked, 10));
      daysHint();
    },
  });
  const daysHint = (): void => {
    const hint = document.getElementById('ai-days-hint');
    if (!hint) return;
    const n = Number(days.value);
    if (n > LONG_TRIP_DAYS) {
      hint.textContent = t('ai.setup.longTrip', { n: LONG_TRIP_DAYS });
      hint.removeAttribute('hidden');
    } else {
      hint.textContent = '';
      hint.setAttribute('hidden', '');
    }
  };
  days.addEventListener('input', () => {
    // The chips follow the number typed in "More options".
    for (const i of Array.from(dayChips.querySelectorAll<HTMLInputElement>('input'))) i.checked = parseInt(i.value, 10) === Number(days.value);
    daysHint();
  });
  const paceChips = chipGroup({
    name: 'ai-pace',
    multi: false,
    options: TRIP_STYLES.map((s) => PACE_LABEL[s]),
    selected: [PACE_LABEL.balanced],
    labelledBy: 'ai-pace-chips-label',
  });

  const keyHint = el('p', { class: 'ai-hint', id: 'ai-key-note' });
  const keyLink = el('a', { href: '#', target: '_blank', rel: 'noopener noreferrer' }, t('ai.setup.getKey'));
  const costNote = el('span', {});
  keyHint.append(keyLink, ' ', costNote);
  // WP-17: what leaves the device, said with the provider's name; follows the provider picker.
  const privacyTo = el('p', { class: 'ai-privacy', id: 'ai-privacy' });
  const keyStatus = el('p', { class: 'ai-hint', id: 'ai-key-status', role: 'status', 'aria-live': 'polite' });
  const syncProvider = (): void => {
    const p = providerById(provider.value) ?? AI_PROVIDERS[0]!;
    keyLink.setAttribute('href', p.keyPageUrl);
    keyLink.textContent = t('ai.setup.getKeyFrom', { provider: p.label });
    costNote.textContent = t(COST_NOTE[p.id]);
    model.setAttribute('placeholder', t('ai.setup.modelPlaceholder', { model: p.fastModel }));
    if (mobile) privacyTo.textContent = t('ai.setup.privacyTo', { provider: p.label });
    // A list belongs to one provider and one key: forget it when either changes.
    modelList.replaceChildren();
    modelListGroup.setAttribute('hidden', '');
    modelStatus.textContent = '';
    testResult.replaceChildren();
    if (state) {
      state.models = [];
      state.shortOverride = null;
    }
    refreshModelPlan();
  };
  provider.addEventListener('change', syncProvider);
  syncProvider();
  key.addEventListener('input', () => {
    modelList.replaceChildren();
    modelListGroup.setAttribute('hidden', '');
    if (state) state.models = [];
    refreshModelPlan();
    // A pasted key says which provider it belongs to (its public prefix); say so when that changes the picker.
    const guess = mobile ? detectProvider(key.value) : null;
    if (guess && guess !== provider.value) {
      provider.value = guess;
      syncProvider();
      keyStatus.textContent = t('ai.setup.keyDetected', { provider: providerById(guess)!.label });
    }
  });
  loadBtn.addEventListener('click', () => void loadModels());
  testBtn.addEventListener('click', () => void runConnectionTest());
  modelList.addEventListener('change', () => {
    model.value = modelList.value;
    refreshModelPlan();
  });
  model.addEventListener('input', () => {
    const i = Array.from(modelList.options).findIndex((o) => o.value === model.value.trim());
    modelList.selectedIndex = i;
    refreshModelPlan();
  });

  const form = el('form', { id: 'ai-setup-form', novalidate: true });
  const startAndDays = el('div', { class: 'form-row' }, field({ id: 'ai-start', label: t('ai.setup.firstDay'), control: start }), field({ id: 'ai-days', label: t('ai.setup.numDays', { max: MAX_REQUEST_DAYS }), control: days }));
  const modelParts = [
    field({ id: 'ai-model', label: t('ai.setup.model'), control: model, hint: t('ai.setup.modelHint') }),
    modelPlan,
    el('div', { class: 'form-actions' }, loadBtn, testBtn),
    modelStatus,
    testResult,
    modelListGroup,
  ];
  const promptField = field({ id: 'ai-prompt', label: t('ai.setup.promptLabel'), control: prompt, hint: t('ai.setup.promptHint', { max: MAX_PROMPT_CHARS }) });
  const daysRow = el('div', { class: 'ai-chip-row' }, el('p', { class: 'ai-chip-label', id: 'ai-days-chips-label' }, t('ai.setup.daysLabel')), dayChips);
  const paceRow = el('div', { class: 'ai-chip-row' }, el('p', { class: 'ai-chip-label', id: 'ai-pace-chips-label' }, t('ai.setup.paceLabel')), paceChips);
  const daysNote = el('p', { class: 'ai-hint', id: 'ai-days-hint', role: 'status', hidden: true });
  const setupError = el('p', { class: 'field-error', id: 'ai-setup-error', role: 'alert', hidden: true });
  const actions = el(
    'div',
    { class: 'form-actions ai-actions' },
    el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-cancel' }, t('common.cancel')),
    el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-express' }, t('ai.setup.surprise')),
    el('button', { type: 'submit', class: 'btn btn-primary', id: 'ai-generate' }, t('ai.setup.plan')),
  );

  if (!mobile) {
    // Before WP-17 (VITE_FEATURE_AI_REMEMBER off): provider, key, model and dates in one fold, the key in this tab's memory only.
    keyUi = null;
    const more = el(
      'details',
      { class: 'ai-more', id: 'ai-more' },
      el('summary', {}, t('ai.setup.more')),
      el('p', { class: 'ai-privacy' }, t('ai.setup.privacy')),
      field({ id: 'ai-provider', label: t('ai.setup.provider'), control: provider }),
      field({ id: 'ai-key', label: t('ai.setup.key'), control: key }),
      keyHint,
      ...modelParts,
      startAndDays,
    );
    if (getAiKey() === '') more.setAttribute('open', '');
    form.append(promptField, daysRow, paceRow, daysNote, more, setupError, actions);
  } else {
    const providerField = field({ id: 'ai-provider', label: t('ai.setup.provider'), control: provider });
    const keyField = field({ id: 'ai-key', label: t('ai.setup.key'), control: key });
    // Offered only with an account: the saved key is filed under it and removed with it at sign-out.
    const remember = el('input', { type: 'checkbox', id: 'ai-remember', name: 'ai-remember', 'aria-describedby': 'ai-remember-hint' });
    const rememberRow = accountId()
      ? el(
          'div',
          { class: 'ai-remember' },
          el('label', { class: 'ai-switch', for: 'ai-remember' }, remember, el('span', {}, t('ai.remember.label'))),
          el('p', { class: 'ai-hint', id: 'ai-remember-hint' }, t('ai.remember.hint')),
        )
      : null;
    const entry = el('div', { class: 'ai-key-entry', id: 'ai-key-entry' }, providerField, keyField, keyHint, rememberRow);
    const savedText = el('p', { class: 'ai-key-saved-text', id: 'ai-key-saved-text' });
    const savedHint = el('p', { class: 'ai-hint', id: 'ai-key-saved-hint' });
    const forgetBtn = el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-forget-key', 'aria-describedby': 'ai-key-saved-hint' }, t('ai.remember.forget'));
    const savedBox = el('div', { class: 'ai-key-saved', id: 'ai-key-saved' }, savedText, savedHint, forgetBtn);
    const showSaved = (isSaved: boolean): void => {
      entry.toggleAttribute('hidden', isSaved);
      savedBox.toggleAttribute('hidden', !isSaved);
      if (isSaved) {
        const p = providerById(provider.value) ?? AI_PROVIDERS[0]!;
        savedText.textContent = t('ai.remember.using', { provider: p.label, masked: maskKey(key.value) });
        savedHint.textContent = t('ai.remember.usingHint', { provider: p.label });
      }
    };
    showSaved(saved !== null);
    forgetBtn.addEventListener('click', () => forgetKey(t('ai.remember.forgotten')));
    const more = el('details', { class: 'ai-more', id: 'ai-more' }, el('summary', {}, t('ai.setup.moreOptions')), paceRow, startAndDays, ...modelParts);
    // The trip comes first; the provider and the key sit in one row that says what is set up. It opens by itself when "Plan my trip"
    // needs a key (see showSetupErrors), and its text always names the provider and where the key lives.
    const connectionState = el('span', { class: 'ai-connection-state', id: 'ai-connection-state' });
    const connection = el(
      'details',
      { class: 'ai-more ai-connection', id: 'ai-connection' },
      el('summary', {}, el('span', { class: 'ai-connection-label' }, t('ai.connection.label')), connectionState),
      el('div', { class: 'ai-key-block', id: 'ai-key-block', role: 'group', 'aria-label': t('ai.setup.keyGroup') }, entry, savedBox, keyStatus),
    );
    const syncConnection = (): void => {
      const p = providerById(provider.value) ?? AI_PROVIDERS[0]!;
      const have = key.value.trim() !== '';
      const kept = !savedBox.hasAttribute('hidden');
      connectionState.textContent = !have ? t('ai.connection.none') : kept ? t('ai.connection.saved', { provider: p.label }) : t('ai.connection.ready', { provider: p.label });
    };
    keyUi = {
      showSaved: (isSaved) => {
        showSaved(isSaved);
        syncConnection();
      },
      say: (text) => void (keyStatus.textContent = text),
    };
    key.addEventListener('input', syncConnection);
    provider.addEventListener('change', syncConnection);
    syncConnection();
    // A first run with no key shows the row closed (the question comes first); a failed key check opens it.
    form.append(promptField, daysRow, startNote, daysNote, connection, privacyTo, more, setupError, actions);
  }

  // A route or draft kept in this tab (FP-09): offered here, above the request, until it is resumed or dropped.
  const resumeBlock = el(
    'div',
    { class: 'ai-resume', id: 'ai-resume', role: 'group', 'aria-label': t('ai.resume.label'), hidden: true },
    el('p', { class: 'ai-resume-text', id: 'ai-resume-text' }),
    el(
      'div',
      { class: 'form-actions' },
      el('button', { type: 'button', class: 'btn-link', id: 'ai-resume-drop' }, t('ai.resume.startOver')),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-resume-go' }, t('ai.resume.resume')),
    ),
  );
  return el(
    'section',
    { 'data-pane': 'setup' },
    el('h2', { id: 'ai-title', tabindex: '-1', 'data-heading': true }, t('ai.title')),
    el('p', { class: 'ai-hint ai-lead' }, t('ai.lead')),
    resumeBlock,
    form,
  );
}

/**
 * "Forget key" and "Use a different key": delete the key this account saved on this device and the one in memory, and show the
 * entry fields again with the cursor in the key field. `message` is what the live region says.
 */
/** The key field in focus; the connection row is opened first, since a field inside a closed row cannot take focus. */
function focusKey(): void {
  document.getElementById('ai-connection')?.setAttribute('open', '');
  document.getElementById('ai-key')?.focus();
}

function forgetKey(message: string): void {
  forgetRememberedKey(accountId());
  clearAiKey();
  const key = document.getElementById('ai-key') as HTMLInputElement | null;
  document.getElementById('ai-connection')?.setAttribute('open', '');
  const box = document.getElementById('ai-remember') as HTMLInputElement | null;
  if (box) box.checked = false;
  if (key) {
    key.value = '';
    key.dispatchEvent(new Event('input'));
  }
  keyUi?.showSaved(false);
  keyUi?.say(message);
  key?.focus();
}

function buildWorking(): HTMLElement {
  return el(
    'section',
    { 'data-pane': 'working', hidden: true, 'aria-busy': 'true' },
    el('h2', { tabindex: '-1', 'data-heading': true }, t('ai.working.title')),
    el('p', { id: 'ai-working-text', role: 'status', 'aria-live': 'polite' }, t('ai.working.route')),
    el('progress', { 'aria-label': t('ai.working.progress') }),
    el(
      'div',
      { class: 'form-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-stop' }, t('common.cancel')),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-working-skip', hidden: true }, t('ai.working.skipQuestions')),
    ),
  );
}

function buildError(): HTMLElement {
  return el(
    'section',
    { 'data-pane': 'error', hidden: true },
    el('h2', { tabindex: '-1', 'data-heading': true, id: 'ai-error-title' }, t('ai.failure.title')),
    el('p', { id: 'ai-error-detail', role: 'alert' }),
    el('ul', { id: 'ai-error-list', class: 'ai-warnings' }),
    el('p', { id: 'ai-error-hint', class: 'ai-hint' }),
    buildTech('ai-error'),
    el(
      'div',
      { class: 'form-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-back' }, t('ai.failure.back')),
      el('button', { type: 'button', class: 'btn btn-primary', id: 'ai-error-load', hidden: true }, t('ai.models.load')),
      el('button', { type: 'button', class: 'btn btn-primary', id: 'ai-error-alt', hidden: true }, t('ai.failure.alt')),
      el('button', { type: 'button', class: 'btn btn-primary', id: 'ai-error-key', hidden: true }, t('ai.failure.newKey')),
      el('button', { type: 'button', class: 'btn btn-primary', id: 'ai-retry' }, t('common.tryAgain')),
    ),
  );
}

function buildPreview(): HTMLElement {
  return el(
    'section',
    { 'data-pane': 'preview', hidden: true },
    el('h2', { tabindex: '-1', 'data-heading': true, id: 'ai-preview-title', class: 'ai-question' }, t('ai.review.title')),
    el('div', { id: 'ai-preview-body' }),
    el('p', { class: 'field-error', id: 'ai-save-error', role: 'alert', hidden: true }),
    el(
      'div',
      { class: 'form-actions', id: 'ai-preview-actions' },
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-discard' }, t('ai.review.discard')),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-edit-request' }, t('ai.review.change')),
      el('button', { type: 'button', class: 'btn btn-primary', id: 'ai-save' }, t('ai.review.save')),
    ),
    el(
      'div',
      { class: 'form-actions', id: 'ai-discard-confirm', hidden: true, role: 'group', 'aria-label': t('ai.review.confirmLabel') },
      el('span', { class: 'ai-confirm-text' }, t('ai.review.confirmText')),
      el('button', { type: 'button', class: 'btn btn-secondary', id: 'ai-discard-no' }, t('ai.review.keep')),
      el('button', { type: 'button', class: 'btn btn-primary', id: 'ai-discard-yes' }, t('ai.review.yesDiscard')),
    ),
  );
}

// ---------------------------------------------------------------------------
// Flow
// ---------------------------------------------------------------------------

function paceValue(): TripStyle {
  const label = readChips(document.getElementById('ai-setup-form')!).find((l) => TRIP_STYLES.some((s) => PACE_LABEL[s] === l));
  return TRIP_STYLES.find((s) => PACE_LABEL[s] === label) ?? 'balanced';
}

function readRequest(): { provider: AiProvider; model: string; request: PlanRequest } {
  const val = (id: string): string => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
  return {
    provider: providerById(val('ai-provider')) ?? AI_PROVIDERS[0]!,
    model: val('ai-model').trim(),
    request: {
      prompt: val('ai-prompt'),
      days: Number(val('ai-days')),
      style: paceValue(),
      startDate: val('ai-start'),
    },
  };
}

const FIELD_ID: Record<RequestProblem['field'], string> = { prompt: 'ai-prompt', days: 'ai-days', startDate: 'ai-start', style: 'ai-pace-chips-label' };

function showSetupErrors(problems: RequestProblem[], keyMissing: boolean): boolean {
  for (const id of ['ai-key', 'ai-prompt', 'ai-days', 'ai-start']) setFieldError(id, null);
  let first: string | null = null;
  if (keyMissing) {
    const p = providerById((document.getElementById('ai-provider') as HTMLSelectElement).value) ?? AI_PROVIDERS[0]!;
    setFieldError('ai-key', isAiRememberEnabled() ? t('ai.setup.pasteKeyTo', { provider: p.label }) : t('ai.setup.pasteKey'));
    first = 'ai-key';
  }
  for (const p of problems) {
    const id = FIELD_ID[p.field];
    setFieldError(id, p.message);
    first ??= id;
  }
  // "More options" opens for an error inside it (with the switch off the key is in there too; with it on the key is not).
  // "More options" and the connection row open for an error inside them (with the switch off the key is in "More options").
  for (const id of ['ai-more', 'ai-connection']) {
    const fold = document.getElementById(id);
    if (first && fold?.contains(document.getElementById(first))) fold.setAttribute('open', '');
  }
  if (first) document.getElementById(first)?.focus();
  return first !== null;
}

function showFailure(title: string, detail: string, hint: string, list: readonly string[] = [], offerModels = false, offerAlt = false, offerKey = false): void {
  document.getElementById('ai-error-key')!.toggleAttribute('hidden', !offerKey);
  const altBtn = document.getElementById('ai-error-alt')!;
  if (offerAlt) altBtn.removeAttribute('hidden');
  else altBtn.setAttribute('hidden', '');
  const loadBtn = document.getElementById('ai-error-load')!;
  if (offerModels) loadBtn.removeAttribute('hidden');
  else loadBtn.setAttribute('hidden', '');
  document.getElementById('ai-error-title')!.textContent = title;
  document.getElementById('ai-error-detail')!.textContent = detail;
  const ul = document.getElementById('ai-error-list')!;
  ul.replaceChildren(...list.map((m) => el('li', {}, m)));
  document.getElementById('ai-error-hint')!.textContent = hint;
  setTech('ai-error', techText());
  show('error');
}

/** The recorded provider calls of this run (the latest few), as plain text; '' when there are none. */
function techText(): string {
  const log = state?.run?.diag ?? [];
  return formatDiagnostics(log.slice(-6));
}

/** Words for the live region when the fast model is tried after a stall. */
function fallbackWords(info: FallbackInfo): string {
  return info.reason === 'no-first-byte' ? t('ai.fallback.slow', { model: info.to }) : t('ai.fallback.overloaded', { model: info.to });
}

/** Words for the live region while a busy provider is waited out before the next try. */
function retryWords(info: RetryInfo): void {
  const secs = Math.max(1, Math.round(info.delayMs / 1000));
  sayIn('ai-working-text', plural('ai.retry.busy', secs, { retry: info.retry, of: info.of }));
}

/** Longest error message kept from a failure that was not a provider answer. */
const MAX_PAGE_ERROR_CHARS = 300;

/**
 * Keep a failure that was not a provider answer (a bug, an object this page could not handle) in the run's
 * "Technical details": the stage, the model and the error's name and message, scrubbed of the key and clipped.
 */
function recordPageError(run: Run, stage: string, model: string, err: unknown): void {
  const name = err instanceof Error ? err.name : typeof err;
  const clean = scrubSecrets(err instanceof Error ? err.message : String(err), getAiKey()).replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  const message = chars.length > MAX_PAGE_ERROR_CHARS ? `${chars.slice(0, MAX_PAGE_ERROR_CHARS).join('')}...` : clean;
  run.diag.push({ stage, attempts: [], pageError: { model, name, message } });
}

/** One generation attempt, from the request to the assembled draft. Replaced by the next "Generate". */
interface Run {
  provider: AiProvider;
  model: string;
  request: PlanRequest;
  window: DraftWindow;
  abort: AbortController;
  cancelled: boolean;
  /** Stage 0: the questions asked and the preferences block made from the answers ('' = none). */
  questions: Question[];
  preferences: string;
  carousel: QuestionCarousel | null;
  /** Tastes from the general question; they pre-fill the first per-city card. */
  globalTastes: string[];
  /** Express ("Surprise me"): no question of any kind. */
  express: boolean;
  plan: CityPlan | null;
  cityView: CityView | null;
  hotelAbort: AbortController | null;
  skipQuestions: AbortController | null;
  /** Stage 1: the route as the AI gave it last, and as the person edited it. */
  original: Outline | null;
  outline: Outline | null;
  adjustments: number;
  /** Stops whose edited dates were refused: they block "Looks good". */
  invalidStops: Set<number>;
  session: StagedSession | null;
  /** Which model each stage uses in this run. */
  models: StageModels;
  /** Provider calls of this run that failed or needed a second attempt, for "Technical details". */
  diag: CallDiagnostics[];
}

/** What the card of the current per-city step holds. */
interface CityView {
  mode: HotelMode | null;
  typed: string;
  options: HotelOption[] | null;
  picked: HotelOption | null;
  loading: boolean;
}

let lastPreferences = '';

function sayIn(id: string, text: string): void {
  const node = document.getElementById(id);
  if (node && node.textContent !== text) node.textContent = text;
}

/** What to show when a stop failed, in words. */
function failureWords(provider: AiProvider): (err: Error) => string {
  return (err) => {
    const info = describeError(err, provider);
    return [info.title, info.detail].filter(Boolean).join(': ');
  };
}

function setBusy(text: string, canSkipQuestions = false): void {
  sayIn('ai-working-text', text);
  const skip = document.getElementById('ai-working-skip')!;
  if (canSkipQuestions) skip.removeAttribute('hidden');
  else skip.setAttribute('hidden', '');
}

/** Back to the request form and forget the run: the person cancelled. */
function cancelRun(): void {
  const run = state?.run;
  if (!run) return;
  run.cancelled = true;
  run.abort.abort();
  run.session?.cancel();
  state!.run = null;
  show('setup');
}

function runIsLive(run: Run): boolean {
  return state?.run === run && !run.cancelled;
}

async function generate(opts: { reuseQuestions?: boolean; express?: boolean } = {}): Promise<void> {
  if (!state || state.pane === 'working' || state.pane === 'building') return;
  const promptEl = document.getElementById('ai-prompt') as HTMLTextAreaElement;
  if (opts.express && promptEl.value.trim() === '') promptEl.value = t('ai.setup.expressPrompt');
  const parsed = readRequest();
  const key = (document.getElementById('ai-key') as HTMLInputElement).value.trim();
  const problems = validateRequest(parsed.request);
  if (showSetupErrors(problems, key === '')) return;

  setAiKey(key);
  if (isAiRememberEnabled()) persistKeyIfAsked(parsed.provider, key);
  state.run?.abort.abort();
  const run: Run = {
    provider: parsed.provider,
    model: parsed.model,
    request: parsed.request,
    window: { start: parsed.request.startDate, end: endDateOf(parsed.request.startDate, parsed.request.days) },
    abort: new AbortController(),
    cancelled: false,
    questions: [],
    preferences: opts.reuseQuestions ? lastPreferences : '',
    carousel: null,
    globalTastes: [],
    express: opts.express === true,
    plan: null,
    cityView: null,
    hotelAbort: null,
    skipQuestions: null,
    original: null,
    outline: null,
    adjustments: 0,
    invalidStops: new Set(),
    session: null,
    models: runModels(parsed.provider, parsed.model),
    diag: [],
  };
  state.run = run;
  state.window = run.window;
  state.retryQuestions = false;
  // A new run replaces whatever an earlier one left to resume.
  clearSnapshot();
  show('working');

  if (opts.reuseQuestions || opts.express) {
    await runOutline(run, '');
    return;
  }
  setBusy(t('ai.working.preparing'), true);
  const q = new AbortController();
  run.skipQuestions = q;
  const onParent = (): void => q.abort();
  run.abort.signal.addEventListener('abort', onParent, { once: true });
  let notice = '';
  try {
    const res = await requestQuestions({
      provider: run.provider,
      apiKey: getAiKey(),
      model: run.models.questions,
      fallbackModels: run.models.fallbackFor(run.models.questions),
      onFallback: (info) => sayIn('ai-working-text', fallbackWords(info)),
      onRetry: retryWords,
      request: run.request,
      signal: q.signal,
      fetchImpl: deps.fetchImpl,
      retryDelaysMs: deps.retryDelaysMs,
    });
    if (!runIsLive(run)) return;
    if (res.ok) {
      run.questions = withTastesQuestion(res.questions);
      showQuestions(run);
      return;
    }
    notice = `${t('ai.working.questionsSkippedWhy', { reason: res.reason })} `;
  } catch (err) {
    if (!runIsLive(run)) return;
    if (!(err instanceof AiProviderError && err.kind === 'aborted')) {
      // Anything else (a bug, an answer this page could not handle) is a failure of this stage on screen, with
      // "Try again" and the details to copy; never a rejected promise nobody handles behind a spinner (FP-02).
      if (!(err instanceof AiProviderError)) recordPageError(run, 'questions', run.models.questions, err);
      const info = describeError(err, run.provider);
      showFailure(info.title, info.detail, info.hint);
      state!.retryQuestions = true;
      return;
    }
    notice = `${t('ai.working.questionsSkipped')} `;
  } finally {
    run.abort.signal.removeEventListener('abort', onParent);
    run.skipQuestions = null;
  }
  await runOutline(run, notice);
}

// ---- one question per screen -----------------------------------------------

function showQuestions(run: Run): void {
  run.carousel = new QuestionCarousel(run.questions);
  renderCurrentQuestion(run);
  show('questions');
}

function renderCurrentQuestion(run: Run): void {
  const c = run.carousel;
  if (!c) return;
  const q = c.current;
  if (!q) {
    finishQuestions(run);
    return;
  }
  const { n, of, followUp } = c.position;
  const step = t(followUp ? 'ai.questions.stepFollowUp' : 'ai.questions.step', { n, of });
  renderQuestionCard(document.getElementById('ai-questions-fields')!, q, c.answerOf(q.id));
  document.getElementById('ai-questions-title')!.textContent = q.text;
  sayIn('ai-questions-step', step);
  document.getElementById('ai-questions-meter')!.style.setProperty('--ai-progress', String(n / of));
  sayIn('ai-questions-status', t('ai.questions.status', { step, text: q.text }));
  document.getElementById('ai-q-back')!.toggleAttribute('hidden', !c.canGoBack);
  if (state?.pane === 'questions') document.getElementById('ai-questions-title')!.focus();
  keepRun(); // FP-09: the questions (paid) and the answers so far survive a reload
}

function readCurrentQuestion(run: Run): void {
  const c = run.carousel;
  const q = c?.current;
  if (c && q) c.answer(readQuestionCard(document.getElementById('ai-questions-fields')!, q));
}

function finishQuestions(run: Run): void {
  const answers = run.carousel?.result() ?? {};
  run.preferences = preferencesBlock(run.questions, answers);
  run.globalTastes = answers[TASTES_QUESTION_ID] ?? [];
  void runOutline(run, '');
}

async function runOutline(run: Run, notice: string, adjustNote?: string): Promise<void> {
  if (!runIsLive(run)) return;
  const adjusting = adjustNote !== undefined;
  show('working');
  setBusy(`${notice}${adjusting ? t('ai.working.adjusting') : t('ai.working.route')}`);
  const onFallback = (info: FallbackInfo): void => {
    if (info.reason === 'no-first-byte') markSlow(info.from);
    sayIn('ai-working-text', fallbackWords(info));
  };
  try {
    const res = await requestOutline({
      provider: run.provider,
      apiKey: getAiKey(),
      model: adjusting ? run.models.adjust : run.models.route,
      fallbackModels: run.models.fallbackFor(adjusting ? run.models.adjust : run.models.route),
      onFallback,
      request: run.request,
      preferences: run.preferences,
      adjust: adjusting && run.outline ? { current: run.outline, note: adjustNote } : undefined,
      signal: run.abort.signal,
      fetchImpl: deps.fetchImpl,
      onRetry: retryWords,
      retryDelaysMs: deps.retryDelaysMs,
    });
    if (!runIsLive(run)) return;
    if (!res.ok) {
      if (adjusting) {
        showRoute(run);
        showRouteError(t('ai.route.adjustFailed', { reason: res.errors[0] ?? t('ai.route.unknownReason') }));
        return;
      }
      showFailure(t('ai.route.notUsable.title'), t('ai.route.notUsable.detail'), t('ai.route.notUsable.hint'), res.errors);
      return;
    }
    run.original = run.outline ? carryNotes(run.outline, res.outline) : res.outline;
    run.outline = run.original;
    if (adjusting) {
      run.adjustments += 1;
      (document.getElementById('ai-route-note') as HTMLTextAreaElement).value = '';
    }
    lastPreferences = run.preferences;
    showRoute(run);
    keepRun();
    sayIn('ai-route-status', adjusting ? t('ai.route.adjusted', { used: run.adjustments, max: MAX_ADJUSTMENTS }) : t('ai.route.ready', { stops: plural('ai.count.stops', run.outline.stops.length) }));
  } catch (err) {
    if (!runIsLive(run)) return;
    if (err instanceof AiProviderError && err.kind === 'aborted') {
      cancelRun();
      return;
    }
    if (!(err instanceof AiProviderError)) recordPageError(run, adjusting ? 'route adjustment' : 'route', adjusting ? run.models.adjust : run.models.route, err);
    const info = describeError(err, run.provider);
    if (adjusting) {
      showRoute(run);
      showRouteError(t('ai.failure.routeUnchanged', { what: [info.title, info.detail].filter(Boolean).join(': ') }));
      return;
    }
    state!.failedModel = run.models.route;
    // A key the provider refused: with the switch on, offer to replace it (and to delete the saved copy) right here.
    const keyRefused = isAiRememberEnabled() && err instanceof AiProviderError && err.kind === 'auth';
    showFailure(info.title, info.detail, info.hint, [], err instanceof AiProviderError && err.kind === 'model_unavailable', err instanceof AiProviderError && isTransient(err), keyRefused);
  }
}

// ---- route checkpoint -------------------------------------------------------

function showRouteError(message: string | null): void {
  const node = document.getElementById('ai-route-error')!;
  node.textContent = message ?? '';
  node.toggleAttribute('hidden', !message);
}

function refreshRouteControls(run: Run): void {
  const note = (document.getElementById('ai-route-note') as HTMLTextAreaElement).value.trim();
  const adjust = document.getElementById('ai-route-adjust') as HTMLButtonElement;
  const changed = run.original && run.outline ? routeChanged(run.original, run.outline) : false;
  const out = run.adjustments >= MAX_ADJUSTMENTS;
  adjust.disabled = out || (!changed && note === '');
  document.getElementById('ai-route-adjust-hint')!.textContent = out
    ? t('ai.route.adjustUsedUp', { max: MAX_ADJUSTMENTS })
    : t('ai.route.adjustHint', { left: plural('ai.count.adjustmentsLeft', MAX_ADJUSTMENTS - run.adjustments) });
}

function showRoute(run: Run): void {
  if (!run.outline) return;
  const o = run.outline;
  run.invalidStops.clear();
  showRouteError(null);
  const days = daysBetween(run.window.start, run.window.end);
  const summary = { name: o.name, stops: plural('ai.count.stops', o.stops.length), start: run.window.start, end: run.window.end };
  sayIn('ai-route-summary', days !== null ? t('ai.route.summaryDays', { ...summary, days: plural('common.days', days + 1) }) : t('ai.route.summary', summary));
  renderRoute(document.getElementById('ai-route-list')!, o, {
    onRemove: (i) => {
      const r = removeStop(run.outline!, i);
      if (!r.ok) {
        showRouteError(r.message);
        return;
      }
      const gone = run.outline!.stops[i]!.city_name;
      run.outline = r.outline;
      showRoute(run);
      keepRun();
      sayIn('ai-route-status', t('ai.route.removed', { city: gone, left: plural('ai.count.stopsLeft', r.outline.stops.length) }));
      document.getElementById('ai-route-title')?.focus();
    },
    onDates: (i, start, end) => {
      const r = setStopDates(run.outline!, i, start, end, run.window);
      if (!r.ok) {
        run.invalidStops.add(i);
        return r.message;
      }
      run.invalidStops.delete(i);
      const reordered = r.outline.stops.some((s, k) => s.city_name !== run.outline!.stops[k]!.city_name);
      run.outline = r.outline;
      keepRun();
      if (reordered) {
        showRoute(run);
        sayIn('ai-route-status', t('ai.route.datesChanged'));
      } else {
        refreshRouteControls(run);
      }
      return null;
    },
    onNote: (i, note) => {
      run.outline = setStopNote(run.outline!, i, note);
      keepRun();
    },
  });
  refreshRouteControls(run);
  show('route');
}

async function adjustRoute(): Promise<void> {
  const run = state?.run;
  if (!run || !run.outline || run.adjustments >= MAX_ADJUSTMENTS) return;
  if (run.invalidStops.size > 0) {
    showRouteError(t('ai.route.fixDatesFirst'));
    return;
  }
  const note = cleanText((document.getElementById('ai-route-note') as HTMLTextAreaElement).value, MAX_ROUTE_NOTE_CHARS);
  await runOutline(run, '', note || 'Please adjust the route to match my edits.');
}

function draftDetails(): void {
  const run = state?.run;
  if (!run || !run.outline) return;
  if (run.invalidStops.size > 0) {
    showRouteError(t('ai.route.fixDatesContinue'));
    return;
  }
  if ((document.getElementById('ai-route-note') as HTMLTextAreaElement).value.trim() !== '') {
    showRouteError(t('ai.route.noteUnsent'));
    return;
  }
  showRouteError(null);
  const session = startSession(run);
  keepRun();
  if (run.express) {
    // Surprise me: no question of any kind, every stop starts at once.
    show('building');
    session.start();
    return;
  }
  // The stops are drafted in the background while the person answers a short card per city: a stop is queued
  // as soon as its tastes are answered or skipped; the hotel never holds a draft back.
  run.plan = new CityPlan(session, run.globalTastes);
  run.cityView = null;
  show('cities');
  renderCityStep(run);
}

/** The stage-2 session of `run` with its build list; `resume`: the stops as a reloaded tab kept them (FP-09). */
function startSession(run: Run, resume?: readonly StopSeed[]): StagedSession {
  const session = new StagedSession({
    provider: run.provider,
    apiKey: getAiKey(),
    model: run.models.details,
    fallbackModels: run.models.fallbackFor(run.models.details),
    request: run.request,
    outline: run.outline!,
    window: run.window,
    preferences: run.preferences,
    signal: run.abort.signal,
    fetchImpl: deps.fetchImpl,
    retryDelaysMs: deps.retryDelaysMs,
    delay: deps.delay,
    onChange: (e) => onStagedEvent(run, e),
    resume,
  });
  run.session = session;
  renderBuildList(document.getElementById('ai-build-list')!, session.stops, {
    onRetry: (i) => {
      if (session.retryStop(i)) afterAction(i);
    },
    onSkip: (i) => {
      if (session.skipStop(i)) afterAction(i);
    },
  });
  refreshBuild(run);
  sayIn('ai-build-detail', '');
  return session;
}

// ---- per-city mini questions ------------------------------------------------

const cityCard = (): HTMLElement => document.getElementById('ai-cities-card')!;

function setCitiesError(message: string | null): void {
  const node = document.getElementById('ai-cities-error')!;
  node.textContent = message ?? '';
  node.toggleAttribute('hidden', !message);
}

function refreshCitiesBackground(run: Run): void {
  const s = run.session;
  const node = document.getElementById('ai-cities-bg');
  if (!s || !node) return;
  const started = s.stops.filter((x) => x.released).length;
  node.textContent = started === 0 ? '' : t('ai.cities.background', { done: s.doneCount, total: s.stops.length });
}

function renderCityStep(run: Run): void {
  const plan = run.plan;
  const step = plan?.step;
  const pos = plan?.position;
  if (!plan || !step || !pos) {
    afterCities(run);
    return;
  }
  setCitiesError(null);
  const card = cityCard();
  const next = document.getElementById('ai-cities-next') as HTMLButtonElement;
  next.disabled = false;
  const stepText = t('ai.cities.step', { n: pos.n, of: pos.of, city: pos.city });
  sayIn('ai-cities-step', stepText);
  const finishing = step.kind === 'hotel' && step.stop === pos.of - 1;
  next.textContent = finishing ? t('ai.cities.finish') : t('ai.cities.next');
  document.getElementById('ai-cities-meter')!.style.setProperty('--ai-progress', String((step.stop * 2 + (step.kind === 'hotel' ? 2 : 1)) / (pos.of * 2)));
  const title = document.getElementById('ai-cities-title')!;
  if (step.kind === 'tastes') {
    title.textContent = t('ai.cities.tastesTitle', { city: pos.city });
    renderTastesCard(card, run.globalTastes);
    document.getElementById('ai-cities-skip')!.textContent = t('ai.cities.skip');
  } else {
    title.textContent = t('ai.cities.hotelTitle', { city: pos.city });
    run.cityView = { mode: null, typed: '', options: null, picked: null, loading: false };
    renderHotelStep(run);
  }
  sayIn('ai-cities-status', t('ai.cities.status', { step: stepText, text: title.textContent ?? '' }));
  refreshCitiesBackground(run);
  if (state?.pane === 'cities') title.focus();
}

function renderHotelStep(run: Run): void {
  const v = run.cityView;
  if (!v) return;
  const card = cityCard();
  setCitiesError(null);
  (document.getElementById('ai-cities-next') as HTMLButtonElement).disabled = v.loading;
  if (v.loading) {
    renderHotelLoading(card);
    return;
  }
  if (v.mode === 'suggest' && v.options) {
    renderHotelOptions(
      card,
      v.options,
      (o) => {
        v.picked = o;
        (document.getElementById('ai-cities-next') as HTMLButtonElement).disabled = false;
      },
      () => {
        v.options = null;
        v.picked = null;
        renderHotelStep(run);
      },
    );
    (document.getElementById('ai-cities-next') as HTMLButtonElement).disabled = v.picked === null;
    document.getElementById('ai-cities-next')!.textContent = t('ai.cities.useHotel');
    return;
  }
  renderHotelChoice(card, v.mode, v.typed, (m) => {
    v.mode = m;
  });
  const typed = card.querySelector<HTMLInputElement>('#ai-hotel-name');
  typed?.addEventListener('input', () => {
    v.typed = typed.value;
  });
}

/** Submit the card on screen (Next / Enter). */
function submitCity(run: Run): void {
  const plan = run.plan;
  const step = plan?.step;
  if (!plan || !step) return;
  if (step.kind === 'tastes') {
    plan.answerTastes(readChips(cityCard()));
    refreshAfterCity(run);
    return;
  }
  const v = run.cityView;
  if (!v) return;
  if (v.mode === 'have') {
    const name = cleanText(v.typed, 120);
    if (!name) {
      setCitiesError(t('ai.cities.typeHotel'));
      cityCard().querySelector<HTMLElement>('#ai-hotel-name')?.focus();
      return;
    }
    plan.answerHotel({ name, lat: null, lng: null });
  } else if (v.mode === 'suggest') {
    if (!v.options) {
      void suggestHotels(run);
      return;
    }
    if (!v.picked) {
      setCitiesError(t('ai.cities.chooseOption'));
      return;
    }
    plan.answerHotel({ name: v.picked.name, lat: null, lng: null });
  } else if (v.mode === 'later') {
    plan.answerHotel(null);
  } else {
    setCitiesError(t('ai.cities.chooseOne'));
    return;
  }
  refreshAfterCity(run);
}

function refreshAfterCity(run: Run): void {
  const s = run.session;
  if (s) for (const st of s.stops) updateBuildStop(document.getElementById('ai-build-list')!, st, failureWords(run.provider));
  keepRun(); // FP-09: the tastes and hotel just answered go with the kept stops
  renderCityStep(run);
}

async function suggestHotels(run: Run): Promise<void> {
  const step = run.plan?.step;
  const v = run.cityView;
  const session = run.session;
  if (!step || !v || !session) return;
  const stop = session.stops[step.stop]!;
  v.loading = true;
  renderHotelStep(run);
  sayIn('ai-cities-status', t('ai.cities.lookingFor', { city: stop.stop.city_name }));
  const abort = new AbortController();
  run.hotelAbort = abort;
  const onParent = (): void => abort.abort();
  run.abort.signal.addEventListener('abort', onParent, { once: true });
  try {
    const res = await requestHotelOptions({
      provider: run.provider,
      apiKey: getAiKey(),
      model: run.models.route,
      fallbackModels: run.models.fallbackFor(run.models.route),
      onFallback: (info) => {
        if (info.reason === 'no-first-byte') markSlow(info.from);
      },
      request: run.request,
      stop: stop.stop,
      tastes: stop.tastes,
      signal: abort.signal,
      fetchImpl: deps.fetchImpl,
      retryDelaysMs: deps.retryDelaysMs,
    });
    if (!runIsLive(run) || run.cityView !== v || run.hotelAbort !== abort) return;
    v.loading = false;
    if (res.ok) {
      v.options = res.options;
      v.picked = null;
      renderHotelStep(run);
      sayIn('ai-cities-status', t('ai.cities.suggestionsFor', { suggestions: plural('ai.count.suggestions', res.options.length), city: stop.stop.city_name }));
      cityCard().querySelector<HTMLElement>('input.ai-chip-input')?.focus();
    } else {
      showHotelFailure(run, v, res.reason);
    }
  } catch (err) {
    if (err instanceof AiProviderError && err.kind === 'aborted') return;
    if (!runIsLive(run) || run.cityView !== v || run.hotelAbort !== abort) return;
    // Anything else is a failure of this card with "Try again", never a spinner left running (FP-02).
    if (!(err instanceof AiProviderError)) recordPageError(run, 'hotel suggestions', run.models.route, err);
    v.loading = false;
    showHotelFailure(run, v, err instanceof AiProviderError ? t('ai.hotel.noAnswer') : t('ai.hotel.pageError'));
  } finally {
    run.abort.signal.removeEventListener('abort', onParent);
    if (run.hotelAbort === abort) {
      run.hotelAbort = null;
      // Whatever happened, this request never leaves its card marked as loading.
      v.loading = false;
    }
  }
}

/** The hotel card says the suggestions failed, with "Try again", "Back to choices" and the details to copy. */
function showHotelFailure(run: Run, v: CityView, reason: string): void {
  renderHotelFailure(
    cityCard(),
    reason,
    () => void suggestHotels(run),
    () => {
      v.options = null;
      renderHotelStep(run);
    },
    techText(),
  );
  (document.getElementById('ai-cities-next') as HTMLButtonElement).disabled = true;
}

/** The questions are over (answered, skipped or "Skip all"): wait for the drafts in the building view. */
function afterCities(run: Run): void {
  run.hotelAbort?.abort();
  run.plan = null;
  run.cityView = null;
  const s = run.session;
  if (!s || !runIsLive(run)) return;
  if (s.complete) {
    finalize(run);
    return;
  }
  refreshBuild(run);
  show('building');
}

/** Keep keyboard focus on the stop whose button was just pressed (the button itself is now hidden). */
function afterAction(index: number): void {
  document.querySelector<HTMLElement>(`#ai-build-list li[data-stop="${index}"]`)?.focus();
}

function refreshBuild(run: Run): void {
  const s = run.session;
  if (!s) return;
  const total = s.stops.length;
  const drafting = s.stops.filter((x) => x.status === 'drafting');
  const failed = s.stops.filter((x) => x.status === 'failed');
  const waiting = s.stops.filter((x) => x.status === 'waiting');
  let text: string;
  if (drafting.length > 0) text = t('ai.build.drafting', { list: formatList(drafting.map((x) => t('ai.build.draftingItem', { city: x.stop.city_name, n: x.index + 1, total }))) });
  else if (waiting.length > 0) text = t('ai.build.waiting');
  else if (failed.length > 0) text = plural('ai.count.stopsNeedDecision', failed.length);
  else text = t('ai.build.assembling');
  sayIn('ai-build-status', text);
  const progress = document.getElementById('ai-build-progress') as HTMLProgressElement;
  progress.max = total;
  progress.value = s.doneCount;
  progress.setAttribute('aria-valuetext', t('ai.build.valueText', { done: s.doneCount, total }));
  document.getElementById('ai-build-use')!.toggleAttribute('hidden', !s.canUseWhatIHave);
}

function onStagedEvent(run: Run, e: StagedEvent): void {
  if (!runIsLive(run) || !run.session) return;
  const s = run.session;
  const list = document.getElementById('ai-build-list')!;
  if (e.type === 'stop') {
    const st = s.stops[e.index]!;
    // FP-09: a stop drafted (paid), skipped or failed is kept for this tab at once, not only when the draft is assembled.
    if (e.to !== 'drafting') keepRun();
    updateBuildStop(list, st, failureWords(run.provider));
    refreshBuild(run);
    refreshCitiesBackground(run);
    if (e.to === 'done') sayIn('ai-build-announce', t('ai.build.isDone', { city: st.stop.city_name, done: s.doneCount, total: s.stops.length }));
    else if (e.to === 'failed') {
      sayIn('ai-build-announce', t('ai.build.hasFailed', { city: st.stop.city_name }));
      setTech('ai-build', techText());
    }
    if (e.to === 'drafting') sayIn('ai-build-detail', '');
  } else if (e.type === 'retry') {
    const secs = Math.max(1, Math.round(e.info.delayMs / 1000));
    const city = s.stops[e.index]!.stop.city_name;
    sayIn('ai-build-detail', plural(s.serialized ? 'ai.build.retryLimited' : 'ai.build.retryBusy', secs, { city, retry: e.info.retry, of: e.info.of }));
  } else if (e.type === 'fallback') {
    if (e.info.reason === 'no-first-byte') markSlow(e.info.from);
    sayIn('ai-build-detail', t('ai.build.cityNote', { city: s.stops[e.index]!.stop.city_name, text: fallbackWords(e.info) }));
  } else if (e.type === 'fatal') {
    const info = describeError(e.error, run.provider);
    state!.failedModel = run.models.details;
    showFailure(info.title, info.detail, info.hint, [], e.error.kind === 'model_unavailable', false);
  } else if (run.plan) {
    // Still answering the city questions: the drafts that are done wait for the person; nothing to announce.
    refreshCitiesBackground(run);
  } else if (s.complete) {
    finalize(run);
  } else if (s.doneCount === 0 && !s.busy && s.stops.every((x) => x.status === 'skipped')) {
    showFailure(t('ai.build.noStop.title'), t('ai.build.noStop.detail'), t('ai.build.noStop.hint'));
  } else {
    refreshBuild(run);
    sayIn('ai-build-announce', t('ai.build.paused'));
  }
}

function finalize(run: Run): void {
  const s = run.session;
  if (!s || !runIsLive(run)) return;
  const res = s.assemble();
  if (!res.ok) {
    showFailure(t('ai.build.notUsable.title'), t('ai.build.notUsable.detail'), t('ai.build.notUsable.hint'), res.errors);
    return;
  }
  state!.draft = res.draft;
  state!.warnings = res.warnings;
  renderPreviewPane();
  show('preview');
  keepRun();
}

const slowMark = (): string => ` ${t('ai.models.slow')}`;
const slowLabel = (id: string, label: string): string => (state?.slow.has(id) && !label.endsWith(slowMark()) ? label + slowMark() : label);

/** Remember that a model was slow to start and say so in the models list and the plan line. */
function markSlow(id: string): void {
  if (!state) return;
  state.slow.add(id);
  const select = document.getElementById('ai-model-list') as HTMLSelectElement | null;
  for (const o of Array.from(select?.options ?? [])) if (o.value === id) o.textContent = slowLabel(id, o.textContent ?? id);
  refreshModelPlan();
}

/** Which model each stage uses for the model the person typed (or none), the loaded list and any override. */
function runModels(provider: AiProvider, typed: string): StageModels {
  const m = stageModels(provider, typed, state?.models ?? []);
  const o = state?.shortOverride;
  if (!o) return m;
  return { ...m, questions: o, route: o, adjust: o, details: typed.trim() || o, fallbackFor: (model) => [o, ...m.fallbackFor(model)].filter((id, i, a) => id !== model && a.indexOf(id) === i) };
}

/** The form line that says which model each stage will use. */
function refreshModelPlan(): void {
  const node = document.getElementById('ai-model-plan');
  if (!node) return;
  const val = (id: string): string => (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
  const provider = providerById(val('ai-provider')) ?? AI_PROVIDERS[0]!;
  const m = runModels(provider, val('ai-model'));
  const slow = [m.questions, m.details].filter((id, i, a) => state?.slow.has(id) && a.indexOf(id) === i);
  node.textContent = describeStageModels(m) + (slow.length > 0 ? ` ${t(slow.length > 1 ? 'ai.models.slowMany' : 'ai.models.slowOne', { models: formatList(slow) })}` : '');
}

/** "Test the connection": a one-word prompt through the streaming and the plain endpoint, then the verdict. */
async function runConnectionTest(): Promise<void> {
  if (!state || state.testAbort) return;
  const val = (id: string): string => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement).value;
  const provider = providerById(val('ai-provider')) ?? AI_PROVIDERS[0]!;
  const keyValue = val('ai-key').trim();
  const box = document.getElementById('ai-test-result')!;
  const btn = document.getElementById('ai-test-connection') as HTMLButtonElement;
  setFieldError('ai-key', null);
  if (keyValue === '') {
    setFieldError('ai-key', t('ai.models.keyFirstTest'));
    focusKey();
    return;
  }
  const model = runModels(provider, val('ai-model')).details;
  const abort = new AbortController();
  state.testAbort = abort;
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  box.replaceChildren(el('p', {}, t('ai.test.streaming', { model })));
  try {
    const r = await testConnection({
      provider,
      apiKey: keyValue,
      model,
      signal: abort.signal,
      fetchImpl: deps.fetchImpl,
      onStep: (step) => {
        if (step === 'non-stream' && state?.testAbort === abort) box.replaceChildren(el('p', {}, t('ai.test.nonStreaming', { model })));
      },
    });
    if (!state || state.testAbort !== abort) return;
    if (isSlowRightNow(r.stream) || isSlowRightNow(r.plain)) markSlow(model);
    renderTestResult(box, r);
  } catch (err) {
    if (!state || state.testAbort !== abort) return;
    if (err instanceof AiProviderError && err.kind === 'aborted') box.replaceChildren(el('p', {}, t('ai.test.cancelled')));
    else box.replaceChildren(el('p', {}, t('ai.test.failed')));
  } finally {
    if (state?.testAbort === abort) {
      state.testAbort = null;
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }
}

let loadingModels: AbortController | null = null;

/** Fill the model select from a provider list and select (and type into the model field) `chosen`. */
function applyModelList(models: readonly ModelChoice[], chosen: string): string {
  if (state) state.models = [...models];
  const select = document.getElementById('ai-model-list') as HTMLSelectElement;
  select.replaceChildren(...models.map((m) => el('option', { value: m.id }, slowLabel(m.id, m.label))));
  select.value = chosen;
  (document.getElementById('ai-model') as HTMLInputElement).value = chosen;
  select.closest('.form-group')?.removeAttribute('hidden');
  return chosen;
}

let switchingModel = false;

/** After an overload that outlasted the retries: list the models, pick a different one and run again. */
async function tryAnotherModel(): Promise<void> {
  if (!state || switchingModel) return;
  const provider = readRequest().provider;
  const key = getAiKey();
  const hint = document.getElementById('ai-error-hint')!;
  const btn = document.getElementById('ai-error-alt') as HTMLButtonElement;
  switchingModel = true;
  btn.disabled = true;
  hint.textContent = t('ai.models.askingOther', { provider: provider.label });
  const abort = new AbortController();
  loadingModels?.abort();
  loadingModels = abort;
  try {
    const models = await listModels({ provider, apiKey: key, signal: abort.signal, fetchImpl: deps.fetchImpl });
    if (!state || loadingModels !== abort) return;
    const failed = state.failedModel || provider.defaultModel;
    const alt = pickAlternativeModel(provider, models, failed);
    if (!alt) {
      hint.textContent = t('ai.models.noOther');
      return;
    }
    applyModelList(models, alt);
    // The model that failed may be the one the short stages use: then they move to the alternative too.
    if (state.run && failed === state.run.models.route) state.shortOverride = alt;
    refreshModelPlan();
    document.getElementById('ai-model-status')!.textContent = plural('ai.count.models', models.length, { model: alt });
    void generate({ reuseQuestions: true });
  } catch (err) {
    if (!state || loadingModels !== abort) return;
    if (err instanceof AiProviderError && err.kind === 'aborted') return;
    const info = describeError(err, provider);
    const what = [info.title, info.detail].filter(Boolean).join(': ');
    hint.textContent = info.hint ? t('ai.failure.joinHint', { what, hint: info.hint }) : what;
  } finally {
    switchingModel = false;
    if (loadingModels === abort) loadingModels = null;
    btn.disabled = false;
  }
}

/** Ask the chosen provider which models the key can use, fill the select and preselect a good default. */
async function loadModels(): Promise<void> {
  if (!state) return;
  const val = (id: string): string => (document.getElementById(id) as HTMLInputElement | HTMLSelectElement).value;
  const provider = providerById(val('ai-provider')) ?? AI_PROVIDERS[0]!;
  const keyValue = val('ai-key').trim();
  const status = document.getElementById('ai-model-status')!;
  const btn = document.getElementById('ai-load-models') as HTMLButtonElement;
  setFieldError('ai-key', null);
  if (keyValue === '') {
    setFieldError('ai-key', t('ai.models.keyFirstLoad'));
    focusKey();
    return;
  }
  loadingModels?.abort();
  const abort = new AbortController();
  loadingModels = abort;
  btn.disabled = true;
  status.textContent = t('ai.models.asking', { provider: provider.label });
  try {
    const models = await listModels({ provider, apiKey: keyValue, signal: abort.signal, fetchImpl: deps.fetchImpl });
    if (!state || loadingModels !== abort) return;
    setAiKey(keyValue);
    const typed = (document.getElementById('ai-model') as HTMLInputElement).value.trim();
    // Keep what the person typed when the provider still has it; otherwise choose the best default.
    const chosen = applyModelList(models, models.some((m) => m.id === typed) ? typed : pickDefaultModel(provider, models));
    status.textContent = plural('ai.count.models', models.length, { model: chosen });
    refreshModelPlan();
  } catch (err) {
    if (!state || loadingModels !== abort) return;
    if (err instanceof AiProviderError && err.kind === 'aborted') return;
    const info = describeError(err, provider);
    const what = [info.title, info.detail].filter(Boolean).join(': ');
    status.textContent = info.hint ? t('ai.failure.joinHint', { what, hint: info.hint }) : what;
  } finally {
    if (loadingModels === abort) {
      loadingModels = null;
      btn.disabled = false;
    }
  }
}

function renderPreviewPane(): void {
  if (!state?.draft) return;
  const body = document.getElementById('ai-preview-body')!;
  body.replaceChildren(
    renderPreview(state.draft, state.warnings, {
      onRemoveDestination: (di) => mutate((d) => d.destinations.splice(di, 1)),
      onRemoveDay: (di, yi) => mutate((d) => d.destinations[di]?.days.splice(yi, 1)),
      onRemoveActivity: (di, yi, ai) => mutate((d) => d.destinations[di]?.days[yi]?.activities.splice(ai, 1)),
    }),
  );
}

function mutate(fn: (d: TripDraft) => unknown): void {
  if (!state?.draft || state.saving) return;
  fn(state.draft);
  renderPreviewPane();
  keepRun();
  document.getElementById('ai-preview-title')?.focus();
}

/** Text edits in the preview go straight into the draft. */
function onPreviewInput(e: Event): void {
  if (!state?.draft || !(e.target instanceof HTMLElement)) return;
  const input = e.target as HTMLInputElement | HTMLTextAreaElement;
  const trip = input.dataset['trip'];
  if (trip === 'name') state.draft.name = input.value;
  else if (trip === 'description') state.draft.description = input.value;
  else if (input.dataset['act']) {
    const [di, yi, ai] = input.dataset['act'].split('.').map(Number) as [number, number, number];
    const act = state.draft.destinations[di]?.days[yi]?.activities[ai];
    if (act) act.name = input.value;
  }
  keepRun();
}

async function save(): Promise<void> {
  if (!state?.draft || state.saving || !state.window) return;
  const err = document.getElementById('ai-save-error')!;
  const showErr = (m: string | null): void => {
    err.textContent = m ?? '';
    if (m) err.removeAttribute('hidden');
    else err.setAttribute('hidden', '');
  };
  showErr(null);

  // Re-check what the person edited with the same rules the model output went through.
  const edited: TripDraft = {
    ...state.draft,
    name: cleanText(state.draft.name, 255),
    description: cleanNotes(state.draft.description ?? '', 2000) || null,
  };
  if (edited.destinations.length === 0) {
    showErr(t('ai.save.noDestination'));
    return;
  }
  if (edited.destinations.some((d) => d.days.some((y) => y.activities.some((a) => cleanText(a.name, 255) === '')))) {
    showErr(t('ai.save.noActivityName'));
    return;
  }
  const checked = validateDraft(edited, state.window);
  if (!checked.ok) {
    showErr(checked.errors[0] ?? t('ai.save.needsFix'));
    return;
  }

  state.saving = true;
  const btn = document.getElementById('ai-save') as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = t('ai.review.saving');
  paneEl('preview').setAttribute('aria-busy', 'true');
  try {
    const importTrip = deps.importTrip ?? (await import('@/api/client')).importTrip;
    const trip = await importTrip(checked.draft);
    clearSnapshot();
    const url = `trip-edit.html?tripId=${encodeURIComponent(String(trip.id))}`;
    // The editor takes the place of the dialog's history entry, so Back from it lands on the dashboard in one step.
    (deps.navigate ?? ((u: string) => (ownsEntry() ? window.location.replace(u) : void (window.location.href = u))))(url);
  } catch (e) {
    if (!state) return;
    state.saving = false;
    btn.disabled = false;
    btn.textContent = t('ai.review.save');
    paneEl('preview').removeAttribute('aria-busy');
    showErr(describeSaveError(e));
  }
}

function discard(): void {
  if (!state) return;
  clearSnapshot();
  state.draft = null;
  state.warnings = [];
  document.getElementById('ai-discard-confirm')!.setAttribute('hidden', '');
  document.getElementById('ai-preview-actions')!.removeAttribute('hidden');
  show('setup');
}

// ---------------------------------------------------------------------------
// Kept in this tab, and the system Back (FP-09)
// ---------------------------------------------------------------------------

/**
 * Keep what is on screen for this tab (aiPlannerResume.ts): the questions and answers, the route, the stops being drafted
 * (FP-09: with every chunk already answered) or the draft. Never the key.
 */
function keepRun(): void {
  if (!state) return;
  const run = state.run;
  const base = { v: 1 as const, savedAt: Date.now(), account: accountId(), warnings: [] as DraftWarning[], draft: null, original: null, outline: null };
  let snap: PlannerSnapshot | null = null;
  if (state.pane === 'preview' && state.draft && state.window) {
    const { language: _language, ...request } = run?.request ?? readRequest().request;
    snap = {
      ...base,
      stage: 'preview',
      provider: run?.provider.id ?? readRequest().provider.id,
      model: run?.model ?? '',
      request,
      window: state.window,
      preferences: run?.preferences ?? '',
      globalTastes: run?.globalTastes ?? [],
      express: run?.express ?? false,
      adjustments: run?.adjustments ?? 0,
      draft: state.draft,
      warnings: state.warnings,
    };
  } else if (run) {
    const { language: _language, ...request } = run.request;
    const common = {
      ...base,
      provider: run.provider.id,
      model: run.model,
      request,
      window: run.window,
      preferences: run.preferences,
      globalTastes: run.globalTastes,
      express: run.express,
      adjustments: run.adjustments,
    };
    if (run.session && run.original && run.outline) {
      snap = { ...common, stage: 'details', original: run.original, outline: run.outline, stops: run.session.seeds() };
    } else if (run.original && run.outline) {
      snap = { ...common, stage: 'route', original: run.original, outline: run.outline };
    } else if (run.carousel && run.questions.length > 0) {
      const { answers, current } = run.carousel.state();
      snap = { ...common, stage: 'questions', questions: run.questions, answers, current };
    }
  }
  if (snap) writeSnapshot(snap);
}

/** The offer above the request: shown while something is kept and no run is on screen. */
function refreshResume(): void {
  const box = document.getElementById('ai-resume');
  if (!box) return;
  const snap = state && !state.run ? readSnapshot(accountId()) : null;
  box.toggleAttribute('hidden', !snap);
  if (!snap) return;
  const name = (snap.stage === 'preview' ? snap.draft?.name : snap.outline?.name)?.trim() || t('ai.title');
  const done = snap.stops?.filter((x) => x.status === 'done').length ?? 0;
  document.getElementById('ai-resume-text')!.textContent =
    snap.stage === 'questions' ? t('ai.resume.questions')
      : snap.stage === 'details' ? t('ai.resume.stops', { name, done, total: snap.stops?.length ?? 0 })
        : t(snap.stage === 'preview' ? 'ai.resume.draft' : 'ai.resume.route', { name });
}

/** Put the request of `snap` back in the form, so "Change the request" and "Try again" start from it. */
function restoreForm(snap: PlannerSnapshot): void {
  const set = (id: string, value: string, event: string): void => {
    const node = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
    if (!node) return;
    node.value = value;
    node.dispatchEvent(new Event(event));
  };
  const key = document.getElementById('ai-key') as HTMLInputElement;
  // A key already in the field belongs to the provider shown; the kept provider is used only when there is none.
  if (key.value.trim() === '') set('ai-provider', snap.provider, 'change');
  set('ai-prompt', snap.request.prompt, 'input');
  set('ai-days', String(snap.request.days), 'input');
  set('ai-start', snap.request.startDate, 'input');
  set('ai-model', snap.model, 'input');
  for (const pace of Array.from(document.querySelectorAll<HTMLInputElement>('input[name="ai-pace"]'))) pace.checked = pace.value === PACE_LABEL[snap.request.style];
}

/** "Resume": the kept route (with the key in the form) or the kept draft, as it was left. */
function resumeRun(): void {
  if (!state) return;
  const snap = readSnapshot(accountId());
  if (!snap) {
    refreshResume();
    return;
  }
  try {
    restoreForm(snap);
    if (snap.stage === 'preview') {
      state.draft = snap.draft;
      state.warnings = snap.warnings;
      state.window = snap.window;
      renderPreviewPane();
      show('preview');
      return;
    }
    // The questions, the route and the stops need the provider again for their next step: the key is never kept, so it comes
    // from the form.
    const key = (document.getElementById('ai-key') as HTMLInputElement).value.trim();
    if (showSetupErrors([], key === '')) return;
    setAiKey(key);
    const provider = providerById(snap.provider) ?? AI_PROVIDERS[0]!;
    const run: Run = {
      provider,
      model: snap.model,
      request: { ...snap.request },
      window: snap.window,
      abort: new AbortController(),
      cancelled: false,
      questions: [],
      preferences: snap.preferences,
      carousel: null,
      globalTastes: snap.globalTastes,
      express: snap.express,
      plan: null,
      cityView: null,
      hotelAbort: null,
      skipQuestions: null,
      original: snap.original,
      outline: snap.outline,
      adjustments: snap.adjustments,
      invalidStops: new Set(),
      session: null,
      models: runModels(provider, snap.model),
      diag: [],
    };
    state.run = run;
    state.window = run.window;
    state.retryQuestions = false;
    lastPreferences = run.preferences;
    if (snap.stage === 'questions') {
      // FP-09: the same questions (no new request), the answers given and the question that was on screen.
      run.questions = snap.questions ?? [];
      run.carousel = QuestionCarousel.resume(run.questions, snap.answers ?? {}, snap.current ?? null);
      show('questions');
      renderCurrentQuestion(run);
      return;
    }
    if (snap.stage === 'details') {
      // FP-09: the stops already drafted are not asked again; the others go on from the chunks they finished. The per-city
      // cards that were not answered are skipped (as "Skip all" does): the draft can still be edited in the preview.
      const session = startSession(run, snap.stops);
      if (session.complete) {
        finalize(run);
        return;
      }
      show('building');
      session.start();
      refreshBuild(run);
      return;
    }
    showRoute(run);
  } catch {
    // Something kept that this page cannot show any more: drop it and stay on the request.
    clearSnapshot();
    state.run = null;
    show('setup');
  }
}

/** The dialog's own history entry: one while it is open, so the system Back steps inside it instead of leaving the page. */
const HISTORY_MARK = 'aiPlanner';
/** Steps back this module asked for (closing the dialog) whose popstate has not arrived yet. */
let historyUnwinds = 0;
let listeningToHistory = false;

function ownsEntry(): boolean {
  const st: unknown = window.history.state;
  return isRecord(st) && st[HISTORY_MARK] === true;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function pushEntry(): void {
  if (ownsEntry()) return;
  try {
    const st: unknown = window.history.state;
    window.history.pushState({ ...(isRecord(st) ? st : {}), [HISTORY_MARK]: true }, '');
  } catch {
    // No history API (or it refused): the dialog still works, Back just leaves the page as before.
  }
}

/** Closing by its own buttons or Escape: take the dialog's entry off again, so Back does not stop at a dead step. */
function dropEntry(): void {
  if (!ownsEntry()) return;
  historyUnwinds += 1;
  window.history.back();
}

/** The system Back while the dialog is open does what Escape does: one step back, never a draft thrown away. */
function onPopState(): void {
  if (historyUnwinds > 0) {
    historyUnwinds -= 1;
    // A step back asked for by an earlier close took the entry of a dialog opened since: put it back.
    if (state) pushEntry();
    return;
  }
  if (!state || ownsEntry()) return;
  if (state.pane === 'setup' || state.pane === 'error') {
    closeAiPlanner();
    return;
  }
  // The dialog stays open, so it keeps an entry for the next Back.
  pushEntry();
  if (state.pane === 'preview') {
    // As with Escape the draft is never dropped by Back: the person is asked, with "Keep draft" focused.
    if (!state.saving) askDiscard();
    return;
  }
  cancelRun();
}

function askDiscard(): void {
  document.getElementById('ai-preview-actions')!.setAttribute('hidden', '');
  document.getElementById('ai-discard-confirm')!.removeAttribute('hidden');
  document.getElementById('ai-discard-no')!.focus();
}

// ---------------------------------------------------------------------------
// Open / close
// ---------------------------------------------------------------------------

export function closeAiPlanner(): void {
  if (!state || state.saving) return;
  if (state.run) {
    state.run.cancelled = true;
    state.run.abort.abort();
    state.run.session?.cancel();
  }
  loadingModels?.abort();
  loadingModels = null;
  state.testAbort?.abort();
  setDiagnosticsSink(null);
  state.focus.release();
  state.root.remove();
  state = null;
  dropEntry();
}

export function isAiPlannerOpen(): boolean {
  return state !== null;
}

/** Open the dialog (idempotent). Returns the overlay element. */
/**
 * What the create-trip sheet already had when the person chose "Draft it with AI" (WCAG 3.3.7, N-01 of
 * docs/design/ux-ronda-4/heuristica-wcag22.md): the place (search text or trip name), the first and the last day. Each is optional.
 */
export interface PlannerPrefill { place?: string; start?: string; end?: string }

/** Put a prefill in the request form, with the same events a person's typing fires (the chips and the notes follow). */
function applyPrefill(p: PlannerPrefill): void {
  const set = (id: string, value: string): void => {
    const node = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
    if (!node) return;
    node.value = value;
    node.dispatchEvent(new Event('input'));
    node.dispatchEvent(new Event('change'));
  };
  const place = cleanText(p.place ?? '', MAX_PROMPT_CHARS);
  const promptEl = document.getElementById('ai-prompt') as HTMLTextAreaElement | null;
  if (place && promptEl && promptEl.value.trim() === '') set('ai-prompt', place);
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (p.start && iso.test(p.start)) {
    set('ai-start', p.start);
    const span = p.end && iso.test(p.end) ? daysBetween(p.start, p.end) : null;
    if (span !== null && span >= 0) set('ai-days', String(Math.min(span + 1, MAX_REQUEST_DAYS)));
  }
}

export function openAiPlanner(prefill?: PlannerPrefill): HTMLElement {
  if (state) return state.root;
  // Publishes --jp-kb so the overlay (and the sticky action bar) lift above the on-screen keyboard.
  initViewportKeyboard();

  const mobile = isAiRememberEnabled();
  // With the switch off a key an earlier build remembered is not used: it is deleted instead of left sitting in storage.
  if (!mobile) forgetRememberedKey(accountId());
  const modal = el('div', { class: mobile ? 'modal ai-modal ai-mobile' : 'modal ai-modal' }, buildSetup(), buildWorking(), buildQuestionsPane(), buildRoutePane(), buildCitiesPane(), buildBuildingPane(), buildError(), buildPreview());
  const root = el('div', { class: 'overlay', id: 'ai-planner-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ai-title' }, modal);
  document.body.append(root);

  const focus = engageModalFocus({
    modal: root,
    // Short form: the heading (the keyboard stays closed until a field is tapped); before WP-17: the provider picker.
    initialFocus: () => document.getElementById(mobile ? 'ai-title' : 'ai-provider'),
    inertTargets: () => [document.querySelector('travel-nav'), document.querySelector('.container')],
    // Escape never throws a draft away or drops a save in flight; while waiting it cancels the request.
    canClose: () => state !== null && !state.saving && state.pane !== 'preview',
    requestClose: () => {
      // While the AI is working, or at a question or the route, Escape steps back to the request; it never closes with work in flight.
      if (state && ['working', 'building', 'questions', 'route', 'cities'].includes(state.pane)) {
        cancelRun();
        return;
      }
      closeAiPlanner();
    },
  });
  state = { root, focus, pane: 'setup', run: null, draft: null, warnings: [], window: null, saving: false, failedModel: '', models: [], shortOverride: null, testAbort: null, slow: new Set(), retryQuestions: false };
  // Provider calls that failed or needed a second attempt are kept for the "Technical details" (not the connection test).
  setDiagnosticsSink((d) => {
    if (d.stage !== 'connection test') state?.run?.diag.push(d);
  });
  refreshModelPlan();
  refreshResume();
  if (!listeningToHistory) {
    window.addEventListener('popstate', onPopState);
    listeningToHistory = true;
  }
  // Without the dialog's entry on top no earlier step back is still on its way (one that had nowhere to go never arrives).
  if (!ownsEntry()) historyUnwinds = 0;
  pushEntry();

  root.addEventListener('click', (e) => {
    if (e.target === root && state && (state.pane === 'setup' || state.pane === 'error')) closeAiPlanner();
  });
  document.getElementById('ai-setup-form')!.addEventListener('submit', (e) => {
    e.preventDefault();
    void generate();
  });
  document.getElementById('ai-cancel')!.addEventListener('click', closeAiPlanner);
  document.getElementById('ai-stop')!.addEventListener('click', cancelRun);
  document.getElementById('ai-build-cancel')!.addEventListener('click', cancelRun);
  document.getElementById('ai-working-skip')!.addEventListener('click', () => state?.run?.skipQuestions?.abort());
  document.getElementById('ai-express')!.addEventListener('click', () => void generate({ express: true }));
  document.getElementById('ai-q-skip')!.addEventListener('click', () => {
    const run = state?.run;
    if (!run?.carousel) return;
    run.carousel.skip();
    renderCurrentQuestion(run);
  });
  document.getElementById('ai-q-back')!.addEventListener('click', () => {
    const run = state?.run;
    if (!run?.carousel) return;
    readCurrentQuestion(run);
    if (run.carousel.back()) renderCurrentQuestion(run);
  });
  document.getElementById('ai-q-skip-all')!.addEventListener('click', () => {
    const run = state?.run;
    if (!run?.carousel) return;
    readCurrentQuestion(run);
    finishQuestions(run);
  });
  document.getElementById('ai-questions-form')!.addEventListener('submit', (e) => {
    e.preventDefault();
    const run = state?.run;
    if (!run?.carousel) return;
    readCurrentQuestion(run);
    run.carousel.next();
    renderCurrentQuestion(run);
  });
  document.getElementById('ai-cities-form')!.addEventListener('submit', (e) => {
    e.preventDefault();
    if (state?.run) submitCity(state.run);
  });
  document.getElementById('ai-cities-skip')!.addEventListener('click', () => {
    const run = state?.run;
    const step = run?.plan?.step;
    if (!run?.plan || !step) return;
    run.hotelAbort?.abort();
    if (step.kind === 'tastes') run.plan.answerTastes(null);
    else run.plan.answerHotel(null);
    refreshAfterCity(run);
  });
  document.getElementById('ai-cities-skip-all')!.addEventListener('click', () => {
    const run = state?.run;
    if (!run?.plan) return;
    run.plan.skipAll();
    afterCities(run);
  });
  document.getElementById('ai-cities-cancel')!.addEventListener('click', cancelRun);
  document.getElementById('ai-route-back')!.addEventListener('click', cancelRun);
  document.getElementById('ai-route-adjust')!.addEventListener('click', () => void adjustRoute());
  document.getElementById('ai-route-go')!.addEventListener('click', draftDetails);
  document.getElementById('ai-route-note')!.addEventListener('input', () => {
    if (state?.run) refreshRouteControls(state.run);
  });
  document.getElementById('ai-build-use')!.addEventListener('click', () => {
    const run = state?.run;
    if (run?.session?.useWhatIHave()) finalize(run);
  });
  document.getElementById('ai-back')!.addEventListener('click', () => show('setup'));
  document.getElementById('ai-error-load')!.addEventListener('click', () => {
    show('setup');
    void loadModels();
  });
  document.getElementById('ai-error-alt')!.addEventListener('click', () => void tryAnotherModel());
  document.getElementById('ai-error-key')!.addEventListener('click', () => {
    document.getElementById('ai-connection')?.setAttribute('open', '');
    show('setup', 'ai-key');
    forgetKey(t('ai.failure.newKeyDone'));
  });
  document.getElementById('ai-retry')!.addEventListener('click', () => void generate(state?.retryQuestions ? {} : { reuseQuestions: true }));
  document.getElementById('ai-edit-request')!.addEventListener('click', () => show('setup'));
  document.getElementById('ai-save')!.addEventListener('click', () => void save());
  document.getElementById('ai-discard')!.addEventListener('click', askDiscard);
  document.getElementById('ai-resume-go')!.addEventListener('click', resumeRun);
  document.getElementById('ai-resume-drop')!.addEventListener('click', () => {
    clearSnapshot();
    refreshResume();
    document.getElementById('ai-title')?.focus();
  });
  document.getElementById('ai-discard-no')!.addEventListener('click', () => {
    document.getElementById('ai-discard-confirm')!.setAttribute('hidden', '');
    document.getElementById('ai-preview-actions')!.removeAttribute('hidden');
    document.getElementById('ai-discard')!.focus();
  });
  document.getElementById('ai-discard-yes')!.addEventListener('click', discard);
  document.getElementById('ai-preview-body')!.addEventListener('input', onPreviewInput);
  if (prefill) applyPrefill(prefill);
  return root;
}

/** For the sign-out path and tests: forget the key and close. */
export function resetAiPlanner(): void {
  clearAiKey();
  clearSnapshot();
  if (state) {
    state.saving = false;
    closeAiPlanner();
  }
}
