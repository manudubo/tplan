/**
 * The words of the account export and deletion (ACC-01), apart from accountDelete.ts so the profile page only
 * loads them with the dialogs (bundle budget). Each message says whether anything was deleted and what to do
 * next, and never shows the raw server text.
 */
import { ApiError } from '@/api/client';
import { lazyMessages, type MessageKey } from '@/i18n';
import { isStepUpAcrEnabled } from '@/modules/stepUpFlag';

export type DeleteFailure =
  | 'reauth'
  | 'stepup'
  | 'mismatch'
  | 'rate'
  | 'unavailable'
  | 'in_progress'
  | 'session'
  | 'network'
  | 'other';

export function classifyDeleteFailure(err: unknown, stepUp: boolean = isStepUpAcrEnabled()): DeleteFailure {
  if (!(err instanceof ApiError)) return 'network';
  if (err.status === 401) return 'session';
  if (err.status === 403 && err.code === 'reauth_required') return 'reauth';
  // Only with VITE_STEPUP_ACR: the server wants a stronger sign-in, offered like the reauth. Level 1 (an account
  // without a passkey) is a fresh password, so it reads as the reauth; anything else names the passkey.
  if (stepUp && err.status === 403 && err.code === 'step_up_required') return err.acrValues === '1' ? 'reauth' : 'stepup';
  if (err.status === 422) return 'mismatch';
  if (err.status === 429) return 'rate';
  if (err.status === 503) return 'unavailable';
  if (err.status === 409 && err.code === 'account_deleting') return 'in_progress';
  return 'other';
}

const DELETE_KEYS = {
  reauth: 'accountDelete.failure.reauth',
  stepup: 'accountDelete.failure.stepup',
  mismatch: 'accountDelete.failure.mismatch',
  rate: 'accountDelete.failure.rate',
  unavailable: 'accountDelete.failure.unavailable',
  in_progress: 'accountDelete.failure.inProgress',
  session: 'accountDelete.failure.session',
  network: 'accountDelete.failure.network',
  other: 'accountDelete.failure.other',
} as const satisfies Record<DeleteFailure, MessageKey>;

const EXPORT_KEYS = {
  ok: 'accountDelete.export.ok',
  rate: 'accountDelete.export.rate',
  large: 'accountDelete.export.large',
  failed: 'accountDelete.export.failed',
  network: 'common.network',
} as const satisfies Record<string, MessageKey>;

/** Honest messages: each says whether anything was deleted and what to do next. Never the raw server text. */
export const DELETE_MESSAGES = lazyMessages<DeleteFailure>(DELETE_KEYS);

export const EXPORT_MESSAGES = lazyMessages<keyof typeof EXPORT_KEYS>(EXPORT_KEYS);

export function exportFailureMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return EXPORT_MESSAGES.network;
  if (err.status === 429) return EXPORT_MESSAGES.rate;
  if (err.status === 413) return EXPORT_MESSAGES.large;
  return EXPORT_MESSAGES.failed;
}

