/**
 * The words of the change queue (WP-11): the ONE status line (the only place the number of waiting changes is written;
 * principle 9 of docs/design/mobile-ux-v2/PLAN.md) and one line per change. Pure: no DOM, no network.
 */
import '@/i18n/areas/queue';
import { plural, t, type MessageKey } from '@/i18n';
import { formatMoney, moneyLocale } from '@/modules/money';
import type { OutboxEntry } from './outbox';
import type { SyncSnapshot } from './sync';

export interface StatusInput {
  snapshot: SyncSnapshot;
  online: boolean;
  /** Unsent changes the browser removed (see index.ts). */
  lost: number;
}

export function counts(entries: readonly OutboxEntry[]): { pending: number; conflict: number; failed: number } {
  return {
    pending: entries.filter((e) => e.state === 'pending').length,
    conflict: entries.filter((e) => e.state === 'conflict').length,
    failed: entries.filter((e) => e.state === 'failed').length,
  };
}

/** The status line. Empty when there is nothing to say (no changes waiting, nothing just sent). */
export function statusText({ snapshot, online, lost }: StatusInput): string {
  const { entries, running, auth, offline, lastSent, storage } = snapshot;
  const { pending, conflict, failed } = counts(entries);
  const parts: string[] = [];
  if (lost > 0) parts.push(plural('queue.status.lost', lost));
  if (storage === 'failed') parts.push(t('queue.status.storageOff'));
  if (pending > 0) {
    if (auth) parts.push(plural('queue.status.auth', pending));
    else if (running && online) parts.push(plural('queue.status.sending', pending));
    else {
      parts.push(plural('queue.status.waiting', pending));
      if (!online) parts.push(t('queue.status.offlineHint'));
      else if (offline) parts.push(t('queue.status.retryLater'));
    }
  } else if (lastSent > 0 && conflict === 0 && failed === 0) {
    parts.push(plural('queue.status.sent', lastSent));
  }
  if (conflict > 0) parts.push(plural('queue.status.conflict', conflict));
  if (failed > 0) parts.push(plural('queue.status.failed', failed));
  return parts.join(' ');
}

const CATEGORY_KEYS = {
  lodging: 'queue.cat.lodging',
  transport: 'queue.cat.transport',
  food: 'queue.cat.food',
  leisure: 'queue.cat.leisure',
  other: 'queue.cat.other',
} as const satisfies Record<string, MessageKey>;

export function categoryLabel(category: unknown): string {
  return typeof category === 'string' && category in CATEGORY_KEYS ? t(CATEGORY_KEYS[category as keyof typeof CATEGORY_KEYS]) : String(category ?? '');
}

/** "Place: Ichiran Ramen", "Expense: ¥1,500, Food", "Note on Fushimi Inari". */
export function entryText(entry: OutboxEntry): string {
  switch (entry.kind) {
    case 'activity.create':
      return t('queue.entry.place', { name: entry.name });
    case 'activity.update':
      return t('queue.entry.note', { name: entry.name });
    case 'expense.create': {
      const minor = Number(entry.payload['amount_minor']);
      const currency = String(entry.payload['currency'] ?? '');
      let amount = `${minor} ${currency}`;
      try {
        amount = formatMoney(minor, currency, moneyLocale());
      } catch {
        /* a currency Intl does not know: the raw amount is still honest */
      }
      return t('queue.entry.expense', { amount, category: categoryLabel(entry.payload['category']) });
    }
  }
}

/** Why a `failed` entry was refused, in a sentence with what it means for the person. */
export function reasonText(entry: OutboxEntry): string {
  const error = entry.error;
  if (!error) return t('queue.reason.invalid');
  if (error.status === 404 || error.code === 'not_found') return t('queue.reason.gone');
  if (error.status === 403 && error.code === 'email_not_verified') return t('queue.reason.verify');
  if (error.status === 403) return t('queue.reason.forbidden');
  // SV-03: `trip_quota_exceeded`, the trip holds as many stops, days or places as it can.
  if (error.status === 422 && (/limit|at most/i.test(error.code) || error.code === 'trip_quota_exceeded')) return t('queue.reason.limit');
  return t('queue.reason.invalid');
}
