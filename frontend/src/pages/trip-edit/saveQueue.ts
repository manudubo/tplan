/**
 * Serial save queue behind the editor's autosave.
 *
 * Every edit is applied locally first and queued here as one API call. Calls
 * run strictly one at a time, in order (a PATCH for a row must come after its
 * POST), and the queue owns the save-status vocabulary the UI shows:
 *
 *   idle      nothing waiting; `lastSavedAt` says when the last call landed
 *   saving    a call is in flight (or queued)
 *   error     the head call failed; transient failures retry by themselves
 *             with growing delays, then wait for the user's Retry
 *   offline   the browser is offline: paused, resumes on its own
 *
 * Permanent failures (422, 404, 409...) cannot succeed by retrying: the call is
 * dropped, recorded in `issues`, and the queue moves on.
 */

import { t } from '@/i18n';
import { isOrderingMismatch, isStaleTrip } from '@/api/statusCompat';
import { saveErrorMessage } from './formHelpers';
import type { Intent, StorageState } from './outbox';

export type SaveStatus = 'idle' | 'saving' | 'error' | 'offline';
export type ErrorKind = 'transient' | 'auth' | 'verify' | 'permanent';

export interface QueueOp {
  /** Human label, e.g. "Add Kyoto" — used in messages. */
  label: string;
  run: () => Promise<void>;
  /** Called when the server refuses this call for good (it is then dropped). */
  onDrop?: (message: string) => void;
  /**
   * FP-01: the call as data, kept on this device until it leaves the queue (outbox.ts). Without it the call lives only in
   * this tab, and the status says so.
   */
  entry?: { id: string; intent: Intent };
}

/** Where the queue keeps its calls on this device (the editor's outbox); the queue only says when one arrives and leaves. */
export interface QueueJournal {
  /** Store the call's entry; true when it is on the device. */
  store(op: QueueOp): Promise<boolean>;
  /** The call left the queue (sent, refused, skipped or taken back): its entry goes. */
  forget(op: QueueOp): void;
}

/** Thrown by an op whose target no longer exists locally (deleted or never created): skipped silently. */
export class SkipOp extends Error {
  constructor(reason = 'skipped') {
    super(reason);
    this.name = 'SkipOp';
  }
}

export interface SaveIssue {
  label: string;
  message: string;
  /** FP-01: somebody else saved the row after the version this change was based on (409 stale_trip, 412, 428). */
  conflict?: boolean;
}

export interface QueueSnapshot {
  status: SaveStatus;
  /** Calls not yet confirmed (including the one in flight). */
  pending: number;
  lastSavedAt: number | null;
  /** Message for status === 'error'. */
  error: { kind: ErrorKind; message: string; willRetry: boolean } | null;
  /** Calls that were dropped because the server refused them for good. */
  issues: SaveIssue[];
  /** FP-01: of the `pending` calls, how many are kept on this device (they survive a closed or discarded tab). Absent: 0. */
  stored?: number;
  /** FP-01: the device storage refused the outbox (private mode, no room): the pending calls live only in this tab. Absent: 'ok'. */
  storage?: StorageState;
  /**
   * FP-01: reading this device's outbox at opening went wrong: it could not be read (`failed`), or some kept changes were
   * unreadable and discarded (`unreadable`). Absent: it read fine (or there is no outbox).
   */
  deviceLoad?: { failed: boolean; unreadable: number };
}

export interface QueueOptions {
  /** Delays between automatic retries of a transient failure. */
  retryDelaysMs?: number[];
  isOnline?: () => boolean;
  now?: () => number;
}

export function classifyError(err: unknown): { kind: ErrorKind; message: string } {
  const e = err as { status?: unknown; code?: unknown } | null;
  const status = e && typeof e === 'object' && typeof e.status === 'number' ? e.status : null;
  if (status === null) return { kind: 'transient', message: t('editor.queue.network') };
  if (status === 401) return { kind: 'auth', message: t('editor.queue.session') };
  if (status === 403) {
    if (e?.code === 'email_not_verified') return { kind: 'verify', message: t('editor.queue.verify') };
    return { kind: 'permanent', message: t('editor.queue.forbidden') };
  }
  if (status === 404) return { kind: 'permanent', message: t('editor.queue.gone') };
  // COLLAB-02: somebody else saved the same row first (409 stale_trip, 412 with API_STATUS_V2), or this save did not say
  // what it saw (428).
  if (isStaleTrip(err) || status === 428) return { kind: 'permanent', message: t('editor.queue.stale') };
  // BE-08 point 6: a reorder of a day whose places changed elsewhere (400 invalid_order today, 409 ordering_mismatch or 422
  // invalid_order with API_STATUS_V2): the same sentence as any change made elsewhere, never retried.
  if (isOrderingMismatch(err)) return { kind: 'permanent', message: t('editor.queue.conflict') };
  // FP-03: the first send of this create is still running on the server; the same key asked again later gets its answer.
  if (status === 409 && e?.code === 'idempotency_in_progress') return { kind: 'transient', message: t('editor.queue.server') };
  if (status === 409) return { kind: 'permanent', message: t('editor.queue.conflict') };
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return { kind: 'transient', message: status === 429 ? t('editor.queue.rate') : t('editor.queue.server') };
  }
  if (status === 422) return { kind: 'permanent', message: saveErrorMessage(err) };
  return { kind: 'permanent', message: t('editor.queue.refused') };
}

/**
 * FP-01: the server refused the change because the row moved on since the version it was based on (somebody else's save, or
 * a change kept on this device for a while). Never retried and never sent without If-Match: the person sees a conflict.
 */
export function isConflict(err: unknown): boolean {
  const e = err as { status?: unknown } | null;
  return isStaleTrip(err) || (e !== null && typeof e === 'object' && e.status === 428);
}

type Listener = (s: QueueSnapshot) => void;

export class SaveQueue {
  private ops: QueueOp[] = [];
  private running = false;
  private paused = false;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSavedAt: number | null = null;
  private error: QueueSnapshot['error'] = null;
  private issues: SaveIssue[] = [];
  private online: boolean;
  private listeners = new Set<Listener>();
  private idleWaiters: Array<() => void> = [];
  private journal: QueueJournal | null = null;
  private stored = new Set<QueueOp>();
  private storage: StorageState = 'ok';
  private deviceLoad: QueueSnapshot['deviceLoad'] = undefined;
  /** FP-01: held while the outbox of a reopened trip is read, so its changes go out before anything new. */
  private held = false;
  private readonly delays: number[];
  private readonly now: () => number;

  /** Stop the retry timer: the editor is being unmounted (nothing may fire into a view that is gone). */
  dispose(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.listeners.clear();
  }

  constructor(opts: QueueOptions = {}) {
    this.delays = opts.retryDelaysMs ?? [1500, 4000, 10000];
    this.now = opts.now ?? Date.now;
    this.online = (opts.isOnline ?? (() => true))();
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  snapshot(): QueueSnapshot {
    let status: SaveStatus = 'idle';
    if (this.error) status = 'error';
    else if (!this.online && this.ops.length > 0) status = 'offline';
    else if (this.ops.length > 0) status = 'saving';
    return {
      status,
      pending: this.ops.length,
      lastSavedAt: this.lastSavedAt,
      error: this.error,
      issues: this.issues.slice(),
      stored: this.ops.filter((op) => this.stored.has(op)).length,
      storage: this.storage,
      ...(this.deviceLoad ? { deviceLoad: { ...this.deviceLoad } } : {}),
    };
  }

  /** FP-01: keep every call that carries an entry on this device too. */
  setJournal(journal: QueueJournal | null): void {
    this.journal = journal;
  }

  /** FP-01: the outbox storage worked or failed (shown by the status, never a crash). */
  setStorage(state: StorageState): void {
    if (this.storage === state) return;
    this.storage = state;
    this.emit();
  }

  /** FP-01: what reading the outbox at opening found; only a problem is kept (the banners then say it). */
  setDeviceLoad(load: { failed: boolean; unreadable: number }): void {
    this.deviceLoad = load.failed || load.unreadable > 0 ? { failed: load.failed, unreadable: load.unreadable } : undefined;
    this.emit();
  }

  /** FP-01: send nothing until `release` (the reopened trip's own changes are being read). */
  hold(): void {
    this.held = true;
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    this.emit();
    void this.drain();
  }

  /**
   * FP-01: put calls read back from this device's outbox at the head of the queue, in their order (they were made before
   * anything typed since the page opened). Their entries are already stored.
   */
  enqueueStored(ops: QueueOp[]): void {
    if (ops.length === 0) return;
    const at = this.running ? 1 : 0;
    this.ops.splice(at, 0, ...ops);
    for (const op of ops) this.stored.add(op);
    this.emit();
    void this.drain();
  }

  /** FP-01: the outbox entries of the calls in this queue (a stored change read back must not be queued twice). */
  entryIds(): Set<string> {
    return new Set(this.ops.flatMap((op) => (op.entry ? [op.entry.id] : [])));
  }

  private keep(op: QueueOp): void {
    if (!this.journal || !op.entry) return;
    void this.journal.store(op).then((ok) => {
      if (ok && this.ops.includes(op)) {
        this.stored.add(op);
        this.emit();
      }
    });
  }

  private leave(op: QueueOp): void {
    this.stored.delete(op);
    if (op.entry) this.journal?.forget(op);
  }

  hasPending(): boolean {
    return this.ops.length > 0;
  }

  enqueue(op: QueueOp): void {
    this.ops.push(op);
    this.keep(op);
    this.emit();
    void this.drain();
  }

  /**
   * Take a call that has not been sent out of the queue (the Undo of a place added a moment ago: nothing about it should ever
   * reach the server). False when the call is the one in flight, or is not queued any more. Taking away the call a paused queue
   * was waiting on (offline, or a failure it was retrying) lets the queue carry on with the next one.
   */
  cancel(op: QueueOp): boolean {
    const i = this.ops.indexOf(op);
    if (i < 0 || (i === 0 && this.running)) return false;
    this.ops.splice(i, 1);
    this.leave(op);
    if (i === 0) {
      if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
      this.error = null;
      this.paused = false;
      this.attempts = 0;
    }
    this.emit();
    void this.drain();
    return true;
  }

  /** The user pressed Retry: try the head call again right away. */
  retry(): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.error = null;
    this.paused = false;
    this.attempts = 0;
    this.emit();
    void this.drain();
  }

  /** Browser went offline / came back. Coming back resumes immediately. */
  setOnline(online: boolean): void {
    if (this.online === online) return;
    this.online = online;
    if (online) {
      if (this.error?.kind === 'transient' || this.paused) this.retry();
      else { this.emit(); void this.drain(); }
    } else {
      this.emit();
    }
  }

  /** FP-01: changes read back from the device that could not be sent (their row is gone): listed like any refused one. */
  addIssues(list: SaveIssue[]): void {
    if (list.length === 0) return;
    this.issues.push(...list);
    this.emit();
  }

  dismissIssues(): void {
    this.issues = [];
    this.emit();
  }

  /** Resolves when nothing is queued or running (a paused queue stays unresolved). */
  idle(): Promise<void> {
    if (!this.running && this.ops.length === 0) return Promise.resolve();
    return new Promise((resolve) => { this.idleWaiters.push(resolve); });
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const fn of this.listeners) fn(snap);
  }

  private settleIdle(): void {
    if (this.running || this.ops.length > 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }

  private async drain(): Promise<void> {
    if (this.running || this.paused || this.held) return;
    this.running = true;
    try {
      while (this.ops.length > 0 && !this.paused) {
        if (!this.online) { this.emit(); break; }
        const op = this.ops[0]!;
        try {
          await op.run();
          this.ops.shift();
          this.leave(op);
          this.attempts = 0;
          this.error = null;
          this.lastSavedAt = this.now();
          this.emit();
        } catch (err) {
          if (err instanceof SkipOp) {
            this.ops.shift();
            this.leave(op);
            this.emit();
            continue;
          }
          const { kind, message } = classifyError(err);
          if (kind === 'permanent') {
            this.ops.shift();
            this.leave(op);
            this.attempts = 0;
            this.issues.push(isConflict(err) ? { label: op.label, message, conflict: true } : { label: op.label, message });
            op.onDrop?.(message);
            this.emit();
            continue;
          }
          if (kind === 'transient' && !this.online) {
            // Not a server problem: wait for the browser to come back.
            this.emit();
            break;
          }
          const delay = kind === 'transient' ? this.delays[this.attempts] : undefined;
          this.attempts += 1;
          this.paused = true;
          this.error = { kind, message, willRetry: delay !== undefined };
          this.emit();
          if (delay !== undefined) {
            this.retryTimer = setTimeout(() => {
              this.retryTimer = null;
              this.paused = false;
              this.error = null;
              this.emit();
              void this.drain();
            }, delay);
          }
          break;
        }
      }
    } finally {
      this.running = false;
      this.emit();
      this.settleIdle();
    }
  }
}
