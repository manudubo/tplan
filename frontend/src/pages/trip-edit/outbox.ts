/**
 * The editor's outbox on this device (FP-01, UX-12; docs/design/editor-persistent-queue.md).
 *
 * Every change the editor queues for the server is also written here, as data, before it is sent: an entry says what the
 * change is (an "intent": add a place to a day, rename a city, move a place to another day...), the version of the row the
 * person saw (sent again as `If-Match`), and for an addition its `Idempotency-Key`. The entry is removed when the server
 * confirms the change, refuses it for good or the person undoes it. When the editor opens a trip it reads the entries left
 * by a tab that was closed or discarded, shows the changes on the trip it just read and sends them again, in order.
 *
 * Rows are named by a ref that survives a reload: `c#12`, `d#7`, `a#40`, `b#3` (city, day, place, idea of the place bank, by
 * server id) or `n:<key>` for a row added on this device whose addition has not been confirmed (the key is its
 * Idempotency-Key, a UUID). When the server confirms an addition, the entries behind it are rewritten to the server ref
 * (`rebind`), and when a save answers a new version, the entries behind it on the same row take that version (`rebase`):
 * the next send after a reload says the version this device itself wrote, so its own saves never conflict, and somebody
 * else's save in between still does.
 *
 * Storage: its own IndexedDB database (`tplan-editor-outbox`), one store, entries keyed by id with an index on `scope`
 * (`<account>|<trip>`): one account never reads another's entries. It holds trip text (names, notes), never a token. The
 * sign-out deletes the database (auth/clientState.ts). Missing, blocked or full storage never breaks the editor: every
 * call resolves, the failure is reported once through `onStorage`, and the editor says the changes live only in this tab.
 */
import { EDITOR_OUTBOX_DB_NAME } from '@/auth/clientState';
import { toStoreError, type SavedErrorKind } from '@/modules/offlineTrip/store';

export const EDITOR_OUTBOX_DB = EDITOR_OUTBOX_DB_NAME;
const STORE = 'entries';
const SCOPE_INDEX = 'scope';

/** A row: `c#<id>`, `d#<id>`, `a#<id>` for a row the server has, `n:<key>` for one added on this device and not confirmed. */
export type RowRef = string;
type Fields = Record<string, unknown>;

export type Intent =
  | { kind: 'trip.patch'; fields: Fields; version?: number }
  | { kind: 'dest.create'; ref: RowRef; idem: string; body: Fields }
  | { kind: 'dest.patch'; ref: RowRef; fields: Fields; version?: number }
  | { kind: 'dest.delete'; ref: RowRef; version?: number }
  | { kind: 'day.create'; ref: RowRef; destRef: RowRef; idem: string; body: Fields }
  | { kind: 'day.patch'; ref: RowRef; fields: Fields; version?: number }
  | { kind: 'hotel.upsert'; destRef: RowRef; body: Fields; version?: number }
  | { kind: 'hotel.delete'; destRef: RowRef; version?: number }
  | { kind: 'act.create'; ref: RowRef; dayRef: RowRef; idem: string; body: Fields }
  | { kind: 'act.patch'; ref: RowRef; fields: Fields; version?: number }
  | { kind: 'act.delete'; ref: RowRef; version?: number }
  | { kind: 'act.move'; ref: RowRef; toDayRef: RowRef; index?: number }
  | { kind: 'day.reorder'; dayRef: RowRef; order: RowRef[]; version?: number }
  // The place bank (0039, docs/design/PLACE-BANK.md): ideas are `b#<id>`. A schedule turns the idea into a place of the
  // day; that place is named `n:<idem>` until the server answers, like a place added on this device.
  // `destRef` (0043): the city of the idea, sent as its `destination_id` once that city has a server id; null = the whole trip.
  | { kind: 'bank.create'; ref: RowRef; idem: string; body: Fields; destRef?: RowRef | null }
  | { kind: 'bank.patch'; ref: RowRef; fields: Fields; version?: number; destRef?: RowRef | null }
  | { kind: 'bank.delete'; ref: RowRef; version?: number }
  | { kind: 'bank.schedule'; ref: RowRef; dayRef: RowRef; idem: string; version?: number }
  /** A place of a day back to the ideas (round 5): `ref` is the place, `ideaRef` (`n:<idem>`) the idea it becomes. */
  | { kind: 'act.toBank'; ref: RowRef; ideaRef: RowRef; idem: string; version?: number };

export type IntentKind = Intent['kind'];
const KINDS: ReadonlySet<string> = new Set<IntentKind>([
  'trip.patch', 'dest.create', 'dest.patch', 'dest.delete', 'day.create', 'day.patch', 'hotel.upsert', 'hotel.delete',
  'act.create', 'act.patch', 'act.delete', 'act.move', 'day.reorder', 'bank.create', 'bank.delete', 'bank.schedule', 'act.toBank',
  'bank.patch',
]);

/**
 * The row whose version an intent carries, or null. A hotel is the hotel of its city (`h@<city ref>`), the order of a day's
 * places is versioned apart from the day itself (`o@<day ref>`, SV-04).
 */
export function versionRow(i: Intent): string | null {
  switch (i.kind) {
    case 'trip.patch': return 't';
    case 'dest.patch': case 'dest.delete': case 'day.patch': case 'act.patch': case 'act.delete': return i.ref;
    case 'bank.delete': case 'bank.schedule': case 'bank.patch': case 'act.toBank': return i.ref;
    case 'hotel.upsert': case 'hotel.delete': return `h@${i.destRef}`;
    case 'day.reorder': return `o@${i.dayRef}`;
    default: return null;
  }
}

export interface OutboxEntry {
  v: 1;
  id: string;
  scope: string;
  /** Order of the changes on this device: strictly increasing. */
  seq: number;
  createdAt: number;
  /** The words of the change ("Add Kyoto"), for the list of refused changes after a reload. */
  label: string;
  intent: Intent;
}

export function isOutboxEntry(v: unknown): v is OutboxEntry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Partial<OutboxEntry>;
  const i = e.intent as Partial<Intent> | undefined;
  return e.v === 1 && typeof e.id === 'string' && e.id !== '' && typeof e.scope === 'string' && e.scope !== '' &&
    typeof e.seq === 'number' && Number.isFinite(e.seq) && typeof e.createdAt === 'number' && typeof e.label === 'string' &&
    typeof i === 'object' && i !== null && typeof i.kind === 'string' && KINDS.has(i.kind);
}

export function outboxScope(account: string, tripId: string): string {
  return `${account}|${tripId}`;
}

/** The storage seam: IndexedDB in the browser, a map in the tests. */
export interface OutboxPort {
  list(scope: string): Promise<unknown[]>;
  put(entries: OutboxEntry[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
}

/** 'ok' until a write fails; then why (no storage at all, or no room left). */
export type StorageState = 'ok' | 'unavailable' | 'full';

function storageStateOf(kind: SavedErrorKind): StorageState {
  return kind === 'quota' ? 'full' : 'unavailable';
}

let lastSeq = 0;
function nextSeq(now: number): number {
  lastSeq = Math.max(lastSeq + 1, now * 1000);
  return lastSeq;
}

export interface Outbox {
  /** The entries left for this scope, oldest first. Unreadable records are left out (and never crash the editor). */
  load(): Promise<OutboxEntry[]>;
  /**
   * `load`, and what went wrong while reading: the storage could not be read at all (`failed`), or some records of this
   * scope were unreadable (`unreadable`; they are deleted, so the next opening does not report them again).
   */
  loadReport(): Promise<OutboxLoad>;
  /** Write one change; resolves true when it is stored, false when the storage refused it (reported through onStorage). */
  add(id: string, label: string, intent: Intent): Promise<boolean>;
  remove(id: string): Promise<void>;
  /** A row added on this device is confirmed: entries that named it by its key name it by its server ref from now on. */
  rebind(from: RowRef, to: RowRef): Promise<void>;
  /** A save answered `version` for `row`: the entries still waiting on that row are based on it now. */
  rebase(row: string, version: number): Promise<void>;
  readonly storage: StorageState;
}

/** What reading the outbox found (FP-01 load notice). */
export interface OutboxLoad {
  entries: OutboxEntry[];
  /** The storage could not be read (no IndexedDB, private mode, a read error): changes kept earlier may exist but are not shown. */
  failed: boolean;
  /** Records of this scope that could not be read (corrupt or from an unknown version); they were deleted. */
  unreadable: number;
}

export interface OutboxOptions {
  now?: () => number;
  /** Called when the storage state changes (first failure, or back to 'ok' after a write that worked). */
  onStorage?: (s: StorageState) => void;
}

/** Replace `from` by `to` in every ref of an intent (also inside `h@` and `o@` rows). */
function rebindIntent(i: Intent, from: RowRef, to: RowRef): Intent {
  const swap = (r: RowRef): RowRef => (r === from ? to : r);
  const out = { ...i } as Record<string, unknown>;
  for (const k of ['ref', 'destRef', 'dayRef', 'toDayRef'] as const) if (typeof out[k] === 'string') out[k] = swap(out[k] as string);
  if (Array.isArray(out['order'])) out['order'] = (out['order'] as RowRef[]).map(swap);
  return out as Intent;
}

export function createOutbox(port: OutboxPort, scope: string, opts: OutboxOptions = {}): Outbox {
  const now = opts.now ?? Date.now;
  let storage: StorageState = 'ok';
  const setStorage = (s: StorageState): void => {
    if (s === storage) return;
    storage = s;
    opts.onStorage?.(s);
  };
  const fail = (err: unknown): void => { setStorage(storageStateOf(toStoreError(err).kind)); };
  // Writes run one after the other (a delete never overtakes the write of the same entry); a failed one never blocks the next.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(job: () => Promise<T>, fallback: T): Promise<T> => {
    const run = chain.then(job).catch((err: unknown) => { fail(err); return fallback; });
    chain = run;
    return run;
  };
  const readAll = async (): Promise<OutboxEntry[]> =>
    (await port.list(scope)).filter(isOutboxEntry).filter((e) => e.scope === scope).sort((a, b) => a.seq - b.seq);
  const readReport = async (): Promise<OutboxLoad> => {
    const rows = await port.list(scope);
    const entries = rows.filter(isOutboxEntry).filter((e) => e.scope === scope).sort((a, b) => a.seq - b.seq);
    const bad = rows.filter((r) => !isOutboxEntry(r));
    // An unreadable record is never sent; it is deleted (when it has a key) so it is reported once, not at every opening.
    const ids = bad.map((r) => (typeof r === 'object' && r !== null ? (r as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === 'string' && id !== '');
    if (ids.length > 0) await port.remove(ids).catch(() => undefined);
    return { entries, failed: false, unreadable: bad.length };
  };
  const rewrite = (change: (e: OutboxEntry) => OutboxEntry | null): Promise<void> => serial(async () => {
    const changed: OutboxEntry[] = [];
    for (const e of await readAll()) {
      const next = change(e);
      if (next) changed.push(next);
    }
    if (changed.length > 0) await port.put(changed);
  }, undefined);
  return {
    get storage() { return storage; },
    load: () => serial(readAll, [] as OutboxEntry[]),
    loadReport: () => serial(readReport, { entries: [], failed: true, unreadable: 0 } as OutboxLoad),
    add: (id, label, intent) => serial(async () => {
      const at = now();
      await port.put([{ v: 1, id, scope, seq: nextSeq(at), createdAt: at, label, intent }]);
      setStorage('ok');
      return true;
    }, false),
    remove: (id) => serial(() => port.remove([id]), undefined),
    rebind: (from, to) => rewrite((e) => {
      const next = rebindIntent(e.intent, from, to);
      return JSON.stringify(next) === JSON.stringify(e.intent) ? null : { ...e, intent: next };
    }),
    rebase: (row, version) => rewrite((e) => {
      if (versionRow(e.intent) !== row || !('version' in e.intent) || e.intent.version === version) return null;
      return { ...e, intent: { ...e.intent, version } as Intent };
    }),
  };
}

/**
 * How many changes this device keeps for one account and trip; 0 when there are none or the storage cannot be read.
 * For the page that could not open the trip (offline): it says the changes are still there (FP-01).
 */
export async function keptChangeCount(account: string, tripId: string, port: OutboxPort = createIdbOutboxPort()): Promise<number> {
  try {
    return (await createOutbox(port, outboxScope(account, tripId)).load()).length;
  } catch {
    return 0;
  }
}

// ---- IndexedDB ------------------------------------------------------------------------------------------------------

function openDb(factory: IDBFactory | undefined): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!factory) { reject(toStoreError(Object.assign(new Error('IndexedDB unavailable'), { name: 'SecurityError' }))); return; }
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(EDITOR_OUTBOX_DB, 1);
    } catch (err) {
      reject(toStoreError(err));
      return;
    }
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'id' }).createIndex(SCOPE_INDEX, 'scope'); };
    req.onsuccess = () => {
      const db = req.result;
      // The sign-out deletes this database: never hold it open against that.
      db.onversionchange = () => { db.close(); opened = null; };
      resolve(db);
    };
    req.onerror = () => reject(toStoreError(req.error));
    req.onblocked = () => reject(toStoreError(Object.assign(new Error('IndexedDB open blocked'), { name: 'SecurityError' })));
  });
}

let opened: Promise<IDBDatabase> | null = null;

/** IndexedDB-backed port. Every failure rejects with a SavedStoreError (the outbox turns it into a storage state). */
export function createIdbOutboxPort(factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB): OutboxPort {
  const db = (): Promise<IDBDatabase> => {
    opened ??= openDb(factory);
    opened.catch(() => { opened = null; });
    return opened;
  };
  const tx = async <T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => {
    const d = await db();
    return new Promise<T | undefined>((resolve, reject) => {
      let t: IDBTransaction;
      try {
        t = d.transaction(STORE, mode);
      } catch (err) {
        opened = null;
        reject(toStoreError(err));
        return;
      }
      let req: IDBRequest<T> | void;
      try {
        req = work(t.objectStore(STORE));
      } catch (err) {
        reject(toStoreError(err));
        return;
      }
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(toStoreError(t.error));
      t.onabort = () => reject(toStoreError(t.error));
    });
  };
  return {
    async list(scope) {
      const rows = await tx<unknown[]>('readonly', (s) => s.index(SCOPE_INDEX).getAll(scope));
      return Array.isArray(rows) ? rows : [];
    },
    async put(entries) {
      await tx('readwrite', (s) => { for (const e of entries) s.put(e); });
    },
    async remove(ids) {
      await tx('readwrite', (s) => { for (const id of ids) s.delete(id); });
    },
  };
}

/** A port in memory: the tests, and the fallback shape of the seam. */
export function createMemoryOutboxPort(): OutboxPort & { rows: Map<string, OutboxEntry>; failWith: Error | null } {
  const rows = new Map<string, OutboxEntry>();
  const port = {
    rows,
    failWith: null as Error | null,
    async list(scope: string) {
      if (port.failWith) throw port.failWith;
      return [...rows.values()].filter((e) => e.scope === scope).map((e) => structuredClone(e));
    },
    async put(entries: OutboxEntry[]) {
      if (port.failWith) throw port.failWith;
      for (const e of entries) rows.set(e.id, structuredClone(e));
    },
    async remove(ids: string[]) {
      if (port.failWith) throw port.failWith;
      for (const id of ids) rows.delete(id);
    },
  };
  return port;
}
