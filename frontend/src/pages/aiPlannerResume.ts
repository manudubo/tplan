/**
 * The "Plan with AI" run kept in this tab (FP-09): a reload, a Back that left the dialog or a tab the browser
 * discarded no longer throws away a route or a draft the person already paid their provider for.
 *
 * What is kept is plain data at every point where a paid answer is waiting for the person: the questions and the
 * answers given so far (stage 'questions'), the route (stage 'route'), the stops being drafted with every chunk already
 * answered (stage 'details', FP-09 second part) and the assembled draft (stage 'preview'). Never the provider key or anything secret: the
 * key stays in this tab's memory (modules/ai/keyStore.ts) and is asked for again when a resumed route needs
 * the provider. sessionStorage ends with the tab; the snapshot is also dropped when the trip is saved or
 * discarded, at sign-out (clearUserStorage and resetAiPlanner), when it belongs to another account and after
 * RESUME_MAX_AGE_MS.
 */

import { AI_RUN_KEY } from '@/auth/clientState';
import { AI_PROVIDERS, type AiProviderId } from '@/data/aiProviders';
import type { DraftWarning, DraftWindow, TripDraft } from '@/modules/ai/draft';
import type { Outline } from '@/modules/ai/outline';
import { TRIP_STYLES, type PlanRequest } from '@/modules/ai/prompt';
import type { Answers, Question } from '@/modules/ai/questions';
import type { StopSeed } from '@/modules/ai/staged';

/** Removed at sign-out with the rest of the person's tab data (auth/clientState.ts clearUserStorage). */
export const RESUME_KEY = AI_RUN_KEY;
/** A snapshot older than this is not offered any more. */
export const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type ResumeStage = 'questions' | 'route' | 'details' | 'preview';

export interface PlannerSnapshot {
  v: 1;
  stage: ResumeStage;
  savedAt: number;
  /** The signed-in account the run belongs to ('' without one). */
  account: string;
  provider: AiProviderId;
  /** The model the person typed for the details ('' = the provider's default). */
  model: string;
  request: Omit<PlanRequest, 'language'>;
  window: DraftWindow;
  preferences: string;
  globalTastes: string[];
  express: boolean;
  original: Outline | null;
  outline: Outline | null;
  adjustments: number;
  draft: TripDraft | null;
  warnings: DraftWarning[];
  /** Stage 'questions': the batch the provider asked, the answers so far and the question on screen. */
  questions?: Question[];
  answers?: Answers;
  current?: string | null;
  /** Stage 'details': every stop of `outline` as it was (done, skipped, or waiting with the chunks it finished). */
  stops?: StopSeed[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isOutline = (v: unknown): v is Outline => isObj(v) && isStr(v['name']) && Array.isArray(v['stops']) && v['stops'].every((s) => isObj(s) && isStr(s['city_name']));
const isDraft = (v: unknown): v is TripDraft => isObj(v) && isStr(v['name']) && Array.isArray(v['destinations']);
const isQuestion = (v: unknown): v is Question => isObj(v) && isStr(v['id']) && isStr(v['text']) && Array.isArray(v['options']);
const isAnswers = (v: unknown): v is Answers => isObj(v) && Object.values(v).every((a) => Array.isArray(a) && a.every(isStr));
const SEED_STATUS: ReadonlySet<unknown> = new Set(['done', 'skipped', 'waiting']);
const isSeed = (v: unknown): v is StopSeed =>
  isObj(v) && SEED_STATUS.has(v['status']) && typeof v['chunkDone'] === 'number' && Array.isArray(v['days']) &&
  Array.isArray(v['warnings']) && Array.isArray(v['tastes']) && (v['hotel'] === null || isObj(v['hotel']));

/** What each stage must hold to be shown again. */
function stageOk(s: Partial<PlannerSnapshot>): boolean {
  switch (s.stage) {
    case 'questions':
      return Array.isArray(s.questions) && s.questions.length > 0 && s.questions.every(isQuestion) && isAnswers(s.answers) &&
        (s.current === null || isStr(s.current));
    case 'route':
      return isOutline(s.outline) && isOutline(s.original);
    case 'details':
      return isOutline(s.outline) && isOutline(s.original) && Array.isArray(s.stops) && s.stops.length === s.outline.stops.length && s.stops.every(isSeed);
    case 'preview':
      return isDraft(s.draft);
    default:
      return false;
  }
}

/** The snapshot as stored, or null when it is missing, unreadable, too old or another account's. */
export function readSnapshot(account: string, now = Date.now()): PlannerSnapshot | null {
  let raw: string | null;
  try {
    raw = window.sessionStorage.getItem(RESUME_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<PlannerSnapshot>;
    const r = s.request;
    const ok =
      s.v === 1 &&
      typeof s.savedAt === 'number' &&
      now - s.savedAt >= 0 &&
      now - s.savedAt <= RESUME_MAX_AGE_MS &&
      s.account === account &&
      AI_PROVIDERS.some((p) => p.id === s.provider) &&
      isStr(s.model) &&
      isObj(r) &&
      isStr(r.prompt) &&
      typeof r.days === 'number' &&
      isStr(r.startDate) &&
      TRIP_STYLES.includes(r.style as never) &&
      isObj(s.window) &&
      isStr(s.window.start) &&
      isStr(s.window.end) &&
      isStr(s.preferences) &&
      Array.isArray(s.globalTastes) &&
      s.globalTastes.every(isStr) &&
      typeof s.adjustments === 'number' &&
      Array.isArray(s.warnings) &&
      stageOk(s);
    if (ok) return s as PlannerSnapshot;
  } catch {
    // Unreadable: dropped below.
  }
  clearSnapshot();
  return null;
}

/** Keep `snap` for this tab. A full or blocked storage only means there is nothing to resume later. */
export function writeSnapshot(snap: PlannerSnapshot): void {
  try {
    window.sessionStorage.setItem(RESUME_KEY, JSON.stringify(snap));
  } catch {
    // Nothing to do: the run still works, it just cannot be resumed after a reload.
  }
}

export function clearSnapshot(): void {
  try {
    window.sessionStorage.removeItem(RESUME_KEY);
  } catch {
    // Storage blocked: there is nothing stored either.
  }
}
