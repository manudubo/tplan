/**
 * Words for the header's save indicator and the recovery banners.
 * Pure: the DOM side only renders what these return.
 */

import { dateLocale, plural, t } from '@/i18n';
import type { QueueSnapshot } from './saveQueue';

export type StatusState = 'idle' | 'saved' | 'saving' | 'error' | 'offline';

export interface StatusView {
  state: StatusState;
  text: string;
  /** When the last save landed ("Last saved at 14:05"), for the tooltip and the screen-reader description; '' before any save. */
  when: string;
}

function whenText(at: number | null): string {
  if (at === null) return t('editor.status.neverSaved');
  // FP-37: the app's language, never the browser's ("Guardado a las 9:41 PM" in a Spanish page).
  const time = new Date(at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
  return t('editor.status.lastSaved', { time });
}

export function describeStatus(s: QueueSnapshot, dirty = false): StatusView {
  const when = whenText(s.lastSavedAt);
  if (s.status === 'error') return { state: 'error', text: t('editor.status.error'), when };
  // FP-01: offline with every waiting change kept on the device says so; otherwise it keeps the older "saves when you are back".
  if (s.status === 'offline') return { state: 'offline', text: allStored(s) ? t('editor.outbox.statusOffline') : t('editor.status.offline'), when };
  if (s.status === 'saving' || dirty) return { state: 'saving', text: t('editor.status.saving'), when };
  if (s.lastSavedAt !== null) return { state: 'saved', text: t('editor.status.saved'), when };
  return { state: 'idle', text: t('editor.status.idle'), when };
}

/** FP-01: every waiting change is on this device (it survives a closed or discarded tab). */
export function allStored(s: QueueSnapshot): boolean {
  return s.pending > 0 && (s.stored ?? 0) >= s.pending;
}

/** FP-01: the sentence for waiting changes that live only in this tab because the device storage refused them; '' otherwise. */
function storageNote(s: QueueSnapshot): string {
  if (s.pending === 0 || allStored(s)) return '';
  if (s.storage === 'full') return t('editor.outbox.storageFull');
  if (s.storage === 'unavailable') return t('editor.outbox.storageOff');
  return '';
}

/**
 * FP-01: the sentence for an outbox that could not be read at opening (no storage, a read error) or that held unreadable
 * changes; '' when it read fine. Shown once: as a toast, or inside the offline or error banner when one is up (UX-14).
 */
export function deviceLoadNote(s: Pick<QueueSnapshot, 'deviceLoad'>): string {
  const d = s.deviceLoad;
  if (!d) return '';
  if (d.failed) return t('editor.outbox.loadFailed');
  return d.unreadable > 0 ? plural('editor.outbox.unreadable', d.unreadable) : '';
}

/** FP-01: how many changes wait, when it is more than the one the banner speaks of. */
function waitingNote(s: QueueSnapshot): string {
  return s.pending > 1 ? plural('editor.outbox.waiting', s.pending) : '';
}

const join = (...parts: string[]): string => parts.filter(Boolean).join(' ');

export interface BannerView {
  kind: 'error' | 'offline' | 'issues';
  /** FP-01: an `issues` banner whose refused changes include one that somebody else's save made stale: Reload shows theirs. */
  conflict?: boolean;
  title: string;
  detail: string;
  /** Show a Retry button. */
  retry: boolean;
  /** Show Reload-from-server. */
  reload: boolean;
  /**
   * The save failed because the session ended. The page already has the one session notice, with Sign in inside
   * (auth/authStatusUI.ts, hosted next to the banners), so no banner of its own says it a second time (WP-03, D-06).
   */
  session: boolean;
}

/** The persistent banner for the current snapshot, or null when there is nothing to say. */
export function describeBanner(s: QueueSnapshot): BannerView | null {
  if (s.error) {
    const auth = s.error.kind === 'auth';
    const verify = s.error.kind === 'verify';
    return {
      kind: 'error',
      title: verify ? t('editor.banner.verify') : t('editor.banner.notSaved'),
      detail: join(s.error.willRetry ? t('editor.banner.retrying', { message: s.error.message }) : s.error.message, waitingNote(s), storageNote(s), deviceLoadNote(s)),
      retry: !auth,
      reload: false,
      session: auth,
    };
  }
  if (s.status === 'offline') {
    return {
      kind: 'offline',
      title: t('editor.banner.offlineTitle'),
      // FP-01: the truth about where the waiting changes are: on the device (they survive the tab) or only on this page.
      detail: join(allStored(s) ? plural('editor.outbox.offlineStored', s.pending) : storageNote(s) || t('editor.banner.offlineDetail'), deviceLoadNote(s)),
      retry: false,
      reload: false,
      session: false,
    };
  }
  if (s.issues.length > 0) {
    const conflicts = s.issues.filter((i) => i.conflict);
    const first = conflicts[0] ?? s.issues[0]!;
    return {
      kind: 'issues',
      ...(conflicts.length > 0 ? { conflict: true } : {}),
      title: conflicts.length > 0 ? t('editor.outbox.conflictTitle') : t('editor.banner.issuesTitle'),
      detail: s.issues.length > 1 ? t('editor.banner.issueMore', { first: `${first.label}: ${first.message}`, n: s.issues.length - 1 }) : `${first.label}: ${first.message}`,
      retry: false,
      reload: true,
      session: false,
    };
  }
  return null;
}
