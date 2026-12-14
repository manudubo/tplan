/**
 * The change queue of the trip page (WP-11): the engine (sync.ts) wired to the phone: the outbox in IndexedDB, the triggers
 * that send (the page opening, the `online` event, the page becoming visible or focused, a backoff timer, the Send now
 * button), the request for durable storage once something is queued, and the check that the browser did not throw the
 * queue away. The page's UI (ui.ts) and quick actions (tools.ts) talk to this object only.
 *
 * Privacy: the outbox holds the person's own changes (place names, notes, expense amounts), per account, in the browser's
 * IndexedDB; it holds no token. It is deleted by a voluntary sign-out and by account deletion (auth/clientState.ts) and
 * never by a 401. Nothing here reads the location: the quick-action sheets do that, once, on a tap.
 */
import { QUEUE_COUNT_KEY_PREFIX } from '@/auth/clientState';
import { requestPersistentStorage } from '@/modules/storagePersist';
import { appDbOpener, SavedStoreError } from '@/modules/offlineTrip/store';
import { outbox as sharedOutbox, type Outbox, type OutboxEntry, type OutboxKind, type OutboxTarget } from './outbox';
import { defaultSyncDeps } from './send';
import { createSyncEngine, type SyncDeps, type SyncEngine, type SyncSnapshot } from './sync';
import { newIdempotencyKey } from '@/api/idempotencyKey';

/** localStorage key (per account) of how many changes the outbox held last: the only way to notice a database that vanished. */
export const COUNT_KEY_PREFIX = QUEUE_COUNT_KEY_PREFIX;

export function readCountMarker(sub: string): number {
  try {
    const n = Number(window.localStorage.getItem(COUNT_KEY_PREFIX + sub));
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeCountMarker(sub: string, count: number): void {
  try {
    if (count > 0) window.localStorage.setItem(COUNT_KEY_PREFIX + sub, String(count));
    else window.localStorage.removeItem(COUNT_KEY_PREFIX + sub);
  } catch {
    /* storage blocked: the loss check is skipped, the queue itself is unaffected */
  }
}

export interface NewChange {
  kind: OutboxKind;
  tripId: string;
  target: OutboxTarget;
  payload: Record<string, unknown>;
  ifMatch?: number | null;
  base?: Record<string, unknown> | null;
  /** The place the entry is about, for the words in lists. */
  name: string;
}

export type EnqueueFailure = 'quota' | 'unavailable';

export class EnqueueError extends Error {
  constructor(readonly kind: EnqueueFailure) {
    super(kind);
    this.name = 'EnqueueError';
  }
}

export interface QueueController {
  engine: SyncEngine;
  /** Keep a change on the phone, then try to send it. Rejects with EnqueueError when it could not be kept. */
  enqueue(change: NewChange): Promise<OutboxEntry>;
  /** How many unsent changes the browser removed since the person last had them (0 when none were lost). */
  lost(): number;
  /** The person has read the "removed" notice. */
  acknowledgeLost(): void;
  snapshot(): SyncSnapshot;
  dispose(): void;
}

const newId = newIdempotencyKey;

export interface CreateQueueOptions {
  sub: string;
  deps?: SyncDeps;
  outbox?: Outbox;
  /** Wire the page's triggers (online, visibility, focus). Off in tests that drive the engine by hand. */
  triggers?: boolean;
  /** Notice that the database was created new while the marker says changes were waiting (default: the app's connection). */
  createdFresh?: () => boolean;
  persist?: () => Promise<unknown>;
}

export async function createQueue(options: CreateQueueOptions): Promise<QueueController> {
  const { sub } = options;
  const store = options.outbox ?? sharedOutbox();
  const base: SyncDeps = options.deps ?? { ...defaultSyncDeps(), outbox: store };
  // The count marker follows what was just READ from the database, never a tab's remembered snapshot: a tab that has not seen
  // another tab's change would otherwise erase the marker when it starts a run, and a database the browser then removes would
  // go unreported (the "removed" notice reads this marker).
  const deps: SyncDeps = { ...base, outbox: { ...base.outbox, list: async (who) => { const rows = await base.outbox.list(who); writeCountMarker(who, rows.length); return rows; } } };
  const engine = createSyncEngine(deps);
  const persist = options.persist ?? requestPersistentStorage;
  const fresh = options.createdFresh ?? (() => appDbOpener().createdFresh());
  let lostCount = 0;

  // The count the last visit left, read BEFORE anything writes it again.
  const marker = readCountMarker(sub);

  await engine.start(sub);
  // The browser can delete a site's storage (a user clearing data, Safari after 7 days away, pressure on a low-end phone).
  // A database created new while the last known count was above zero is exactly that: say so, never pretend.
  if (marker > 0 && engine.snapshot().entries.length === 0 && engine.snapshot().storage === 'ok' && fresh()) lostCount = marker;
  // The database going away under an open page (the browser cleared the storage, or something deleted the database): reload,
  // and if the new database is empty and was just created while entries were known, those entries are gone: say so.
  appDbOpener().onDropped(() => {
    const before = engine.snapshot().entries.length;
    void engine.reload().then(async () => {
      if (before > 0 && engine.snapshot().entries.length === 0 && engine.snapshot().storage === 'ok' && fresh()) {
        lostCount += before;
        await engine.reload(); // say it now
      }
    });
  });

  const trigger = (): void => { void engine.flush(); };
  const onVisible = (): void => { if (document.visibilityState === 'visible') trigger(); };
  if (options.triggers !== false) {
    window.addEventListener('online', trigger);
    window.addEventListener('focus', trigger);
    document.addEventListener('visibilitychange', onVisible);
  }

  return {
    engine,
    async enqueue(change) {
      let entry: OutboxEntry;
      try {
        entry = await store.add({
          id: newId(),
          sub,
          tripId: change.tripId,
          kind: change.kind,
          target: change.target,
          payload: change.payload,
          ifMatch: change.ifMatch ?? null,
          base: change.base ?? null,
          name: change.name,
          createdAt: Date.now(),
          attempts: 0,
          nextAttemptAt: 0,
          state: 'pending',
          error: null,
          theirs: null,
        });
      } catch (err) {
        throw new EnqueueError(err instanceof SavedStoreError && err.kind === 'quota' ? 'quota' : 'unavailable');
      }
      lostCount = 0;
      await engine.reload();
      // Asked only now that the person has queued something (never on load): keep this origin's storage out of eviction.
      void persist().catch(() => undefined);
      void engine.flush();
      return entry;
    },
    lost: () => lostCount,
    acknowledgeLost() { lostCount = 0; },
    snapshot: () => engine.snapshot(),
    dispose() {
      engine.stop();
      if (options.triggers !== false) {
        window.removeEventListener('online', trigger);
        window.removeEventListener('focus', trigger);
        document.removeEventListener('visibilitychange', onVisible);
      }
    },
  };
}
