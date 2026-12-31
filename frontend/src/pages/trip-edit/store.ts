/**
 * The editor's state and its persistence.
 *
 * Every mutation is applied to the in-memory trip immediately (optimistic) and
 * queued as one API call on the SaveQueue. The trip is plain mutable objects
 * addressed by their stable client `_key`; server ids are filled in when the
 * create call answers, and calls read the current id/values at run time so a
 * quick edit after "add" still lands on the right row.
 *
 *  - field edits are debounced per row and coalesced into one PATCH
 *  - deletes are deferred: the row disappears at once, "Undo" brings it back,
 *    the DELETE is only sent once the undo window closes
 *  - moves to another day work the same way (shown at once, "Undo" puts the
 *    place back, the move call is sent when the window closes) and are rolled
 *    back locally when the server refuses them
 *  - failed creates that the server refuses for good are rolled back locally
 */

import { plural, t as tr } from '@/i18n';
import type * as Client from '@/api/client';
import type { ApiTrip } from '@/types';
import { newIdempotencyKey } from '@/api/idempotencyKey';
import { SaveQueue, SkipOp, type QueueOp } from './saveQueue';
import { versionRow, type Intent, type Outbox, type OutboxEntry, type RowRef } from './outbox';
import { batch, signal, type Signal } from './signals';
import { googleMapsPlaceUrl } from '@/modules/mapsLink';
import { TransitEditor, type TransitApi } from './transitEditor';
import {
  dayChips,
  dayColor,
  dominantCountry,
  moveItem,
  newKey,
  newTempId,
  nextOrderIndex,
  sortDestinationsChronologically,
  isUndatedDestination,
  normalizeTrip,
  suggestDestinationDates,
  isTempId,
  keepVersion,
  versionArg,
  type EActivity,
  type EBankPlace,
  type EDay,
  type EDest,
  type EHotel,
  type ETrip,
} from './model';

export type EditorApi = Pick<
  typeof Client,
  | 'updateTrip' | 'revokeTripShare'
  | 'createDestination' | 'updateDestination' | 'deleteDestination'
  | 'createDay' | 'updateDay' | 'deleteDay'
  | 'upsertHotel' | 'deleteHotel'
  | 'createActivity' | 'updateActivity' | 'deleteActivity' | 'reorderActivities' | 'moveActivityToDay'
  | 'createBankPlace' | 'deleteBankPlace' | 'scheduleBankPlace' | 'updateBankPlace' | 'unscheduleActivity'
> & TransitApi;

/** What changed, so views re-render only what they must. */
export type StoreEvent =
  // rows added / removed / moved / ids resolved. `cause` marks what the person just did to a place (reorder,
  // delete, undo): those are the changes worth animating; a server answer or a rollback carries none.
  | { kind: 'structure'; cause?: 'reorder' | 'remove' | 'restore' }
  // A value of an existing row changed. `key` and `fields` say which row and which fields when only that
  // one place changed (a keystroke): the row repaints itself from its own signal (`rowSignal`) and nothing
  // else needs to run. Without them, anything may have changed.
  | { kind: 'field'; key?: string; fields?: readonly string[] }
  | { kind: 'trip' };     // trip-level fields (name, dates, public)

export interface UndoInfo {
  label: string;
  /** What happened to `label`; default "Deleted". */
  verb?: UndoVerb;
}

/** What an undo window is for: moved, sorted, back to ideas (round 5) or spread over the days (round 5); none = deleted. */
export type UndoVerb = 'moved' | 'sorted' | 'toBank' | 'spread';

/** `silent`: no undo window and no Undo bar; the move is queued at once (the caller has its own Undo, WP-13). */
export interface MoveOptions {
  silent?: boolean;
}

export interface StoreOptions {
  debounceMs?: number;
  undoMs?: number;
}

export const DEFAULT_ZOOM = 12;
/** Undo window of a place or hotel (was 7 s; 8 s plus the pause while the bar is held, WCAG 2.2.1). */
export const UNDO_MS = 8000;
/** A whole city (with its days and places) is a bigger loss: a window 1.25 times longer (10 s by default). */
export const UNDO_DESTINATION_FACTOR = 1.25;

/** Activity fields whose edit touches only its own row (and, later, the preview). */
const ROW_LOCAL: ReadonlySet<string> = new Set(['name', 'time', 'notes', 'maps_url', 'address']);

type ActivityFields = Partial<Pick<EActivity, 'name' | 'time' | 'notes' | 'maps_url' | 'address' | 'is_optional' | 'is_generic' | 'lat' | 'lng'>>;
type DestFields = Partial<Pick<EDest, 'city_name' | 'country' | 'start_date' | 'end_date' | 'zoom_level' | 'lat' | 'lng'>>;
type TripFields = Partial<Pick<ETrip, 'name' | 'description' | 'start_date' | 'end_date' | 'is_public' | 'cover_image_url' | 'countries'>>;
type DayFields = Partial<Pick<EDay, 'label' | 'color_hex'>>;

interface Pending {
  fields: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  enqueue: (fields: string[]) => void;
}

interface Located {
  dest: EDest;
  day?: EDay;
  act?: EActivity;
}

function pick<T extends object>(source: T, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = (source as Record<string, unknown>)[k] ?? null;
  return out;
}

function hotelBody(hotel: Pick<EHotel, 'name' | 'lat' | 'lng' | 'url' | 'check_in_date' | 'check_out_date'>): Parameters<EditorApi['upsertHotel']>[2] {
  return {
    name: hotel.name,
    lat: hotel.lat,
    lng: hotel.lng,
    url: hotel.url ?? null,
    check_in_date: hotel.check_in_date,
    check_out_date: hotel.check_out_date,
  };
}

export class EditorStore {
  trip: ETrip;
  readonly queue: SaveQueue;
  /** Legs between stops (TRANSIT-01); works on `trip.transits` and saves through `queue`. */
  readonly transitEditor: TransitEditor;
  private listeners = new Set<(e: StoreEvent) => void>();
  private undoListeners = new Set<(u: UndoInfo | null) => void>();
  private pending = new Map<string, Pending>();
  private rows = new Map<string, Signal<number>>();
  /** What the person is doing while an event is emitted (see StoreEvent). */
  private cause: 'reorder' | 'remove' | 'restore' | undefined;
  private reorderQueued = new Set<string>();
  /** The reorder call waiting per day (one per day: later drags change what it sends). */
  private reorderOps = new WeakMap<EDay, QueueOp>();
  /**
   * The queued calls of each place added in this session (its create first, then edits and moves made before they were sent),
   * so an Undo of the add can take them all back (undoAdd). Only places added here are tracked.
   */
  private ownOps = new WeakMap<EActivity, QueueOp[]>();
  /** Same for a day row created on the way (ensureDay): an undone add must not leave an empty day waiting to be created. */
  private dayOps = new WeakMap<EDay, QueueOp>();
  /** The create of an idea saved in this session, so removing it before it left takes the create back instead. */
  private bankOps = new WeakMap<EBankPlace, QueueOp>();
  /** order_index the server holds per destination (_key), to save only what a renumbering changed. */
  private persistedOrder = new Map<string, number>();
  /**
   * Activities with a move to another day not yet confirmed by the server, and where the server
   * still has them. Saves that run before the move lands (field edits, a day reorder) must address
   * the server's day, not the one the user already dropped the place on.
   */
  private home = new Map<string, { act: EActivity; dest: EDest; day: EDay; pending: number }>();
  private lastDelete: { label: string; verb?: UndoVerb; undo: () => void; commit: () => void; ms: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
  /** The undo timer is paused while the user is on the undo bar (focus, hover or touch). */
  private undoHeld = false;
  /** FP-01: this device's outbox for the trip (null in tests and before the account is known). */
  private outbox: Outbox | null = null;
  /** FP-01: the ref of a row added on this device until the server confirms it (`n:<its Idempotency-Key>`), both ways. */
  private newRefs = new WeakMap<object, RowRef>();
  private byNewRef = new Map<RowRef, EDest | EDay | EActivity | EBankPlace>();
  private readonly debounceMs: number;
  private readonly undoMs: number;

  constructor(trip: ApiTrip, private readonly api: EditorApi, queue = new SaveQueue(), opts: StoreOptions = {}) {
    this.trip = normalizeTrip(trip);
    this.adoptOrder();
    this.queue = queue;
    this.transitEditor = new TransitEditor(this, api);
    this.debounceMs = opts.debounceMs ?? 600;
    this.undoMs = opts.undoMs ?? UNDO_MS;
  }

  // ---- subscriptions ------------------------------------------------------

  subscribe(fn: (e: StoreEvent) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  onUndo(fn: (u: UndoInfo | null) => void): () => void {
    this.undoListeners.add(fn);
    return () => { this.undoListeners.delete(fn); };
  }

  private emit(kind: StoreEvent['kind']): void;
  private emit(kind: 'field', key: string, fields: readonly string[]): void;
  private emit(kind: StoreEvent['kind'], key?: string, fields?: readonly string[]): void {
    const e: StoreEvent = key !== undefined ? { kind: 'field', key, fields: fields ?? [] }
      : kind === 'structure' && this.cause ? { kind, cause: this.cause } : { kind } as StoreEvent;
    for (const fn of this.listeners) fn(e);
  }

  private because(cause: 'reorder' | 'remove' | 'restore', fn: () => void): void {
    this.cause = cause;
    try { fn(); } finally { this.cause = undefined; }
  }

  /**
   * One signal per place, bumped when that place's own fields change. A row reads it inside an `effect`, so a
   * keystroke wakes that row and no other (the cost of typing does not depend on how many places the day has).
   * Never dropped: a signal is a few words, bounded by the places of the trip, and a view that replaces another
   * builds its rows before the old ones are disposed, so both must see the same signal.
   */
  rowSignal(key: string): Signal<number> {
    let s = this.rows.get(key);
    if (!s) { s = signal(0); this.rows.set(key, s); }
    return s;
  }


  private emitUndo(u: UndoInfo | null): void {
    for (const fn of this.undoListeners) fn(u);
  }

  // ---- lookup ---------------------------------------------------------------

  locate(key: string): Located | null {
    for (const dest of this.trip.destinations) {
      if (dest._key === key) return { dest };
      for (const day of dest.days) {
        if (day._key === key) return { dest, day };
        for (const act of day.activities) if (act._key === key) return { dest, day, act };
      }
    }
    return null;
  }

  dest(key: string): EDest | undefined {
    return this.trip.destinations.find((d) => d._key === key);
  }

  private liveId(id: string): string {
    if (isTempId(id)) throw new SkipOp('row not created');
    return id;
  }

  private tripId(): string {
    return this.trip.id;
  }

  // ---- unsynced work ----------------------------------------------------------

  /** Edits that are not yet confirmed by the server (debounced, queued, or deferred deletes). */
  hasUnsynced(): boolean {
    return this.pending.size > 0 || this.queue.hasPending() || this.lastDelete !== null || this.transitEditor.hasPending();
  }

  /** FP-01: edits not in the queue yet (still being typed, an undo window open, a leg's own timers): they are not on the device. */
  hasUnqueued(): boolean {
    return this.pending.size > 0 || this.lastDelete !== null || this.transitEditor.hasPending();
  }

  /** Send everything buffered now: debounced edits and the pending delete. Call on blur / step change / page hide. */
  flush(): void {
    for (const p of [...this.pending.values()]) {
      if (p.timer) clearTimeout(p.timer);
      p.timer = null;
      const fields = [...p.fields];
      p.fields.clear();
      p.enqueue(fields);
    }
    this.pending.clear();
    this.transitEditor.flush();
    this.commitDelete();
  }

  /**
   * Debounced, coalesced field save for one row. `enqueue` builds the queue op
   * with the then-current values of `fields`.
   */
  private schedule(rowKey: string, fields: string[], enqueue: (fields: string[]) => void, immediate = false): void {
    let p = this.pending.get(rowKey);
    if (!p) {
      p = { fields: new Set(), timer: null, enqueue };
      this.pending.set(rowKey, p);
    }
    for (const f of fields) p.fields.add(f);
    p.enqueue = enqueue;
    if (p.timer) clearTimeout(p.timer);
    const fire = (): void => {
      const entry = this.pending.get(rowKey);
      if (!entry) return;
      this.pending.delete(rowKey);
      entry.timer = null;
      enqueue([...entry.fields]);
    };
    if (immediate) fire();
    else {
      p.timer = setTimeout(fire, this.debounceMs);
    }
  }

  private op(op: QueueOp): void {
    this.settleSpread();
    this.queue.enqueue(op);
  }

  /** Queue a call that belongs to one place; for a place added in this session it is remembered so undoAdd can take it back. */
  private opOf(act: EActivity, op: QueueOp): void {
    this.settleSpread();
    this.ownOps.get(act)?.push(op);
    this.queue.enqueue(op);
  }

  /** Any other change makes a pending "Spread over the days" final first: its calls go before the change that follows. */
  private settleSpread(): void {
    if (this.lastDelete?.verb === 'spread') this.commitDelete();
  }

  // ---- outbox on this device (FP-01) -----------------------------------------------------------

  /** Keep every queued change on this device too, so a closed or discarded tab loses nothing (outbox.ts). */
  attachOutbox(outbox: Outbox | null): void {
    this.outbox = outbox;
    this.queue.setJournal(outbox ? {
      store: (op) => (op.entry ? outbox.add(op.entry.id, op.label, op.entry.intent) : Promise.resolve(false)),
      forget: (op) => { if (op.entry) void outbox.remove(op.entry.id); },
    } : null);
  }

  /** The ref of a row that survives a reload, or null for a row added here whose ref is unknown (the change then stays in the tab). */
  private refOf(row: { id: string }, type: 'c' | 'd' | 'a' | 'b'): RowRef | null {
    return isTempId(row.id) ? this.newRefs.get(row) ?? null : `${type}#${row.id}`;
  }

  private bornHere(row: EDest | EDay | EActivity | EBankPlace, idem: string): RowRef {
    const ref = `n:${idem}`;
    this.newRefs.set(row, ref);
    this.byNewRef.set(ref, row);
    return ref;
  }

  /** The change as data for the outbox; none when a ref is missing (the change then lives only in this tab). */
  private entry(intent: Intent | null): QueueOp['entry'] {
    return intent ? { id: newIdempotencyKey(), intent } : undefined;
  }

  /** A save answered a new version of `row`: the changes still waiting on the device for that row are based on it. */
  private track(row: string | null, version: number | undefined): void {
    if (row && version !== undefined) void this.outbox?.rebase(row, version);
  }

  /** An addition was confirmed: the waiting changes name the row by its server id, based on the version it answered. */
  private confirmed(row: EDest | EDay | EActivity | EBankPlace, type: 'c' | 'd' | 'a' | 'b'): void {
    const before = this.newRefs.get(row);
    const now = `${type}#${row.id}`;
    if (before) {
      this.byNewRef.delete(before);
      this.newRefs.delete(row);
      void this.outbox?.rebind(before, now);
    }
    this.track(now, row.version);
  }

  private reorderIntent(day: EDay): Intent | null {
    const dayRef = this.refOf(day, 'd');
    const order = day.activities.map((a) => this.refOf(a, 'a'));
    if (!dayRef || order.some((r) => r === null)) return null;
    return { kind: 'day.reorder', dayRef, order: order as RowRef[], version: day.order_version };
  }

  /** The create's body as it is sent: the stored entry carries the same one, so a resend after a reload matches the key. */
  private async sameBody(op: QueueOp, body: Record<string, unknown>): Promise<void> {
    const i = op.entry?.intent;
    if (!this.outbox || !op.entry || !i || !('body' in i) || JSON.stringify(i.body) === JSON.stringify(body)) return;
    const next = { ...i, body } as Intent;
    op.entry.intent = next;
    await this.outbox.add(op.entry.id, op.label, next);
  }

  // ---- trip -------------------------------------------------------------------

  patchTrip(fields: TripFields, immediate = false): void {
    Object.assign(this.trip, fields);
    this.schedule('trip', Object.keys(fields), (keys) => {
      this.op({
        label: tr('editor.op.saveTrip'),
        // FP-01: publishing is never sent again on its own after a reload (the person decides it on screen), so it stays in the tab.
        entry: this.entry(keys.includes('is_public') ? null : { kind: 'trip.patch', fields: pick(this.trip, keys), version: this.trip.version }),
        run: async () => {
          // SV-04: say which version of the trip this edit is based on (a save from another tab is then 409, shown like any stale save).
          const res = await this.api.updateTrip(this.tripId(), pick(this.trip, keys) as Parameters<EditorApi['updateTrip']>[1], ...versionArg(this.trip));
          keepVersion(this.trip, res);
          this.track('t', this.trip.version);
          // F8: the slug rotates on every visibility change, so the one the server returns for a private
          // trip is never a live link; keep none rather than a stale one.
          const saved = res as { public_slug?: string | null; is_public?: boolean } | undefined;
          const slug = saved?.is_public === false ? null : saved?.public_slug;
          if (slug !== undefined && slug !== this.trip.public_slug) {
            this.trip.public_slug = slug;
            this.emit('trip');
          }
        },
      });
    }, immediate);
    this.emit('trip'); // after `schedule`, so the save indicator already sees the edit waiting ("Saving…")
  }

  /**
   * The cover changed outside the save queue (a photo upload or its removal, answered by the server, or a link that replaced
   * the photo): mirror the server's state. Not queued, not undoable: the person already has the answer on screen.
   */
  adoptCover(cover: { cover_image_url: string | null; cover_version: string | null }): void {
    this.trip.cover_image_url = cover.cover_image_url;
    this.trip.cover_version = cover.cover_version;
    this.emit('trip');
  }

  /**
   * Revoke the share link (F8): wait for the edits already queued, then ask the server to make the
   * trip private with a new slug. Not queued: the person is waiting for the answer and a failure must
   * be shown, not retried in the background. Rejects with the API error.
   */
  async revokeShare(): Promise<void> {
    this.flush();
    await this.queue.idle();
    const updated = await this.api.revokeTripShare(this.tripId());
    this.trip.is_public = updated.is_public;
    this.trip.public_slug = updated.public_slug;
    keepVersion(this.trip, updated); // the revoke bumps the trip's version (SV-04)
    this.emit('trip');
  }

  // ---- destinations -------------------------------------------------------------

  /**
   * The loaded list is chronological (normalizeTrip); remember what the server stored and number
   * the rows to match the list. The difference is saved with the next structural change.
   */
  private adoptOrder(): void {
    this.persistedOrder = new Map(this.trip.destinations.map((d) => [d._key, d.order_index]));
    this.trip.destinations.forEach((d, i) => { d.order_index = i; });
  }

  /** Put the list back in date order and number it; true when the order changed. */
  private resortDestinations(): boolean {
    const before = this.trip.destinations;
    const sorted = sortDestinationsChronologically(before);
    const changed = sorted.some((d, i) => d !== before[i]);
    if (changed) this.trip.destinations = sorted;
    this.trip.destinations.forEach((d, i) => { d.order_index = i; });
    return changed;
  }

  /** Save the order_index of every confirmed destination whose number differs from the server's. */
  private persistOrder(): void {
    for (const d of this.trip.destinations) {
      if (isTempId(d.id) || this.persistedOrder.get(d._key) === d.order_index) continue;
      this.schedule(`dest:${d._key}`, ['order_index'], (keys) => {
        const ref = this.refOf(d, 'c');
        this.op({
          label: tr('editor.op.reorder', { name: d.city_name }),
          entry: this.entry(ref ? { kind: 'dest.patch', ref, fields: pick(d, keys), version: d.version } : null),
          run: async () => {
            const live = this.dest(d._key);
            if (!live) throw new SkipOp('deleted');
            const sent = live.order_index;
            const saved = await this.api.updateDestination(this.tripId(), this.liveId(live.id), pick(live, keys) as Parameters<EditorApi['updateDestination']>[2], ...versionArg(live));
            keepVersion(live, saved);
            this.track(this.refOf(live, 'c'), live.version);
            this.persistedOrder.set(live._key, sent);
          },
        });
      }, true);
    }
  }

  /**
   * Add a destination for a searched place.
   * Pass `opts.start_date` / `opts.end_date` to use explicit dates (U2); otherwise dates are
   * suggested to follow the previous destination. The destination is inserted at the correct
   * chronological position in the in-memory array (B1).
   */
  addDestination(
    place: { name: string; country: string; lat: number | null; lng: number | null },
    opts: { nights?: number; start_date?: string | null; end_date?: string | null } = {},
  ): EDest {
    const { nights = 2, start_date: explicitStart, end_date: explicitEnd } = opts;
    const dates = (explicitStart !== undefined || explicitEnd !== undefined)
      ? { start_date: explicitStart ?? null, end_date: explicitEnd ?? null }
      : suggestDestinationDates(this.trip, this.trip.destinations, nights);
    const dest: EDest = {
      _key: newKey('c'),
      id: newTempId(),
      trip_id: this.trip.id,
      city_name: place.name,
      country: place.country || dominantCountry(this.trip.destinations) || '—',
      start_date: dates.start_date,
      end_date: dates.end_date,
      lat: place.lat,
      lng: place.lng,
      zoom_level: DEFAULT_ZOOM,
      order_index: nextOrderIndex(this.trip.destinations),
      days: [],
      hotel: null,
    };
    this.trip.destinations.push(dest);
    // Chronological position (undated last, ties keep insertion order), numbered to match.
    this.resortDestinations();
    this.emit('structure');
    const destKey = newIdempotencyKey();
    const bodyOf = (): Parameters<EditorApi['createDestination']>[1] => ({
      city_name: dest.city_name,
      country: dest.country,
      start_date: dest.start_date,
      end_date: dest.end_date,
      lat: dest.lat,
      lng: dest.lng,
      zoom_level: dest.zoom_level,
      order_index: dest.order_index,
    });
    let destBody: Parameters<EditorApi['createDestination']>[1] | undefined;
    const destOp: QueueOp = {
      label: tr('editor.op.add', { name: dest.city_name }),
      entry: this.entry({ kind: 'dest.create', ref: this.bornHere(dest, destKey), idem: destKey, body: bodyOf() }),
      run: async () => {
        // FP-03: the body is taken once and every retry sends it with the same key (a changed body is another request).
        if (!destBody) { destBody = bodyOf(); await this.sameBody(destOp, destBody); }
        const created = await this.api.createDestination(this.tripId(), destBody, { idempotencyKey: destKey });
        dest.id = String(created.id);
        keepVersion(dest, created);
        this.confirmed(dest, 'c');
        this.persistedOrder.set(dest._key, dest.order_index);
        this.emit('structure');
      },
      onDrop: () => this.dropDestination(dest._key),
    };
    this.op(destOp);
    this.persistOrder(); // neighbours the insertion (or an earlier out-of-order save) renumbered
    return dest;
  }

  private dropDestination(key: string): void {
    const i = this.trip.destinations.findIndex((d) => d._key === key);
    if (i >= 0) {
      this.trip.destinations.splice(i, 1);
      this.emit('structure');
    }
  }

  patchDestination(key: string, fields: DestFields, immediate = false): void {
    const dest = this.dest(key);
    if (!dest) return;
    Object.assign(dest, fields);
    this.schedule(`dest:${key}`, Object.keys(fields), (keys) => {
      const ref = this.refOf(dest, 'c');
      this.op({
        label: tr('editor.op.save', { name: dest.city_name }),
        entry: this.entry(ref ? { kind: 'dest.patch', ref, fields: pick(dest, keys), version: dest.version } : null),
        run: async () => {
          if (!this.dest(key)) throw new SkipOp('deleted');
          const saved = await this.api.updateDestination(this.tripId(), this.liveId(dest.id), pick(dest, keys) as Parameters<EditorApi['updateDestination']>[2], ...versionArg(dest));
          keepVersion(dest, saved);
          this.track(this.refOf(dest, 'c'), dest.version);
        },
      });
    }, immediate);
    this.emit('field');
    if ('start_date' in fields || 'end_date' in fields) {
      if (this.resortDestinations()) this.persistOrder();
      this.emit('structure');
    }
  }

  /**
   * Move a destination to `toIndex` in the route (0-based). Renumbers and saves changed order_index
   * values. Stops with dates are placed by their dates, so only an undated stop moves, and only
   * among the undated ones (they stay after every dated stop).
   */
  moveDestination(key: string, toIndex: number): void {
    const from = this.trip.destinations.findIndex((d) => d._key === key);
    if (from < 0 || !isUndatedDestination(this.trip.destinations[from]!)) return;
    toIndex = Math.max(toIndex, this.trip.destinations.findIndex(isUndatedDestination));
    const moved = moveItem(this.trip.destinations, from, toIndex);
    if (moved === this.trip.destinations) return;
    // renumber in place: queued ops and views hold row references
    moved.forEach((d, i) => { d.order_index = i; });
    this.trip.destinations = moved;
    this.emit('structure');
    this.persistOrder();
  }

  removeDestination(key: string): void {
    const i = this.trip.destinations.findIndex((d) => d._key === key);
    if (i < 0) return;
    const dest = this.trip.destinations[i]!;
    this.trip.destinations.splice(i, 1);
    this.emit('structure');
    this.deferDelete(`${dest.city_name}`, () => {
      this.trip.destinations.splice(Math.min(i, this.trip.destinations.length), 0, dest);
      this.emit('structure');
    }, () => {
      const ref = this.refOf(dest, 'c');
      this.op({
        label: tr('editor.op.delete', { name: dest.city_name }),
        entry: this.entry(ref ? { kind: 'dest.delete', ref, version: dest.version } : null),
        run: async () => { await this.api.deleteDestination(this.tripId(), this.liveId(dest.id), ...versionArg(dest)); },
      });
    }, undefined, Math.round(this.undoMs * UNDO_DESTINATION_FACTOR));
  }

  // ---- hotel ------------------------------------------------------------------------

  setHotel(destKey: string, h: { name: string; lat: number | null; lng: number | null; url?: string | null }): void {
    const dest = this.dest(destKey);
    if (!dest) return;
    const hotel: EHotel = dest.hotel ?? {
      _key: newKey('h'), id: newTempId(), name: h.name, lat: h.lat, lng: h.lng,
      check_in_date: dest.start_date, check_out_date: dest.end_date, url: null,
    };
    hotel.name = h.name;
    hotel.lat = h.lat;
    hotel.lng = h.lng;
    if (h.url !== undefined) hotel.url = h.url;
    dest.hotel = hotel;
    this.emit('structure');
    this.schedule(`hotel:${destKey}`, ['name'], () => {
      const destRef = this.refOf(dest, 'c');
      this.op({
        label: tr('editor.op.saveHotel', { name: dest.city_name }),
        entry: this.entry(destRef ? { kind: 'hotel.upsert', destRef, body: hotelBody(hotel), version: hotel.version } : null),
        run: async () => {
          if (!this.dest(destKey) || dest.hotel !== hotel) throw new SkipOp('gone');
          const saved = await this.api.upsertHotel(this.tripId(), this.liveId(dest.id), hotelBody(hotel), ...versionArg(hotel));
          if (isTempId(hotel.id)) hotel.id = String(saved.id);
          keepVersion(hotel, saved);
          const at = this.refOf(dest, 'c');
          this.track(at && `h@${at}`, hotel.version);
        },
      });
    }, true);
  }

  removeHotel(destKey: string): void {
    const dest = this.dest(destKey);
    const hotel = dest?.hotel;
    if (!dest || !hotel) return;
    dest.hotel = null;
    this.emit('structure');
    this.deferDelete(hotel.name, () => { dest.hotel = hotel; this.emit('structure'); }, () => {
      const destRef = this.refOf(dest, 'c');
      this.op({
        label: tr('editor.op.removeHotel', { name: dest.city_name }),
        entry: this.entry(destRef && !isTempId(hotel.id) ? { kind: 'hotel.delete', destRef, version: hotel.version } : null),
        run: async () => {
          // Never saved (its upsert was skipped because the hotel was removed first): nothing to delete.
          if (isTempId(hotel.id)) throw new SkipOp('hotel never saved');
          await this.api.deleteHotel(this.tripId(), this.liveId(dest.id), ...versionArg(hotel));
        },
      });
    });
  }

  // ---- days ---------------------------------------------------------------------------

  /** The day row for `date`, creating it (locally now, on the server in order) when it only exists as a chip. */
  ensureDay(destKey: string, date: string): EDay | null {
    const dest = this.dest(destKey);
    if (!dest) return null;
    const existing = dest.days.find((d) => d.date === date);
    if (existing) return existing;
    const chips = dayChips(dest);
    const idx = Math.max(0, chips.findIndex((c) => c.date === date));
    const day: EDay = {
      _key: newKey('d'),
      id: newTempId(),
      date,
      label: null,
      color_hex: dayColor(idx),
      order_index: nextOrderIndex(dest.days),
      activities: [],
    };
    dest.days.push(day);
    dest.days.sort((a, b) => a.date.localeCompare(b.date) || a.order_index - b.order_index);
    this.emit('structure');
    const dayKey = newIdempotencyKey();
    const bodyOf = (): Parameters<EditorApi['createDay']>[2] => ({ date: day.date, label: day.label, color_hex: day.color_hex, order_index: day.order_index });
    let dayBody: Parameters<EditorApi['createDay']>[2] | undefined;
    const destRef = this.refOf(dest, 'c');
    const dayOp: QueueOp = {
      label: tr('editor.op.addDay', { date }),
      entry: this.entry(destRef ? { kind: 'day.create', ref: this.bornHere(day, dayKey), destRef, idem: dayKey, body: bodyOf() } : null),
      run: async () => {
        if (!dayBody) { dayBody = bodyOf(); await this.sameBody(dayOp, dayBody); }
        const created = await this.api.createDay(this.tripId(), this.liveId(dest.id), dayBody, { idempotencyKey: dayKey });
        day.id = String(created.id);
        keepVersion(day, created);
        this.confirmed(day, 'd');
        this.emit('structure');
      },
      onDrop: () => {
        const i = dest.days.indexOf(day);
        if (i >= 0) { dest.days.splice(i, 1); this.emit('structure'); }
      },
    };
    this.dayOps.set(day, dayOp);
    this.op(dayOp);
    return day;
  }

  patchDay(dayKey: string, fields: DayFields): void {
    const loc = this.locate(dayKey);
    if (!loc?.day) return;
    const { dest, day } = loc;
    Object.assign(day, fields);
    this.schedule(`day:${dayKey}`, Object.keys(fields), (keys) => {
      const ref = this.refOf(day, 'd');
      this.op({
        label: tr('editor.op.save', { name: day.date }),
        entry: this.entry(ref ? { kind: 'day.patch', ref, fields: pick(day, keys), version: day.version } : null),
        run: async () => {
          if (!this.locate(dayKey)) throw new SkipOp('deleted');
          const saved = await this.api.updateDay(this.tripId(), this.liveId(dest.id), this.liveId(day.id), pick(day, keys) as Parameters<EditorApi['updateDay']>[3], ...versionArg(day));
          keepVersion(day, saved);
          this.track(this.refOf(day, 'd'), day.version);
        },
      });
    });
    this.emit('field');
  }

  // ---- activities -------------------------------------------------------------------------

  addActivity(destKey: string, date: string, data: ActivityFields & { name: string }): EActivity | null {
    const day = this.ensureDay(destKey, date);
    const dest = this.dest(destKey);
    if (!day || !dest) return null;
    const act: EActivity = {
      _key: newKey('a'),
      id: newTempId(),
      name: data.name,
      lat: data.lat ?? null,
      lng: data.lng ?? null,
      notes: data.notes ?? null,
      time: data.time ?? null,
      maps_url: data.maps_url ?? null,
      address: data.address ?? null,
      is_optional: data.is_optional ?? false,
      is_generic: data.is_generic ?? false,
      order_index: nextOrderIndex(day.activities),
      // WP-16: on a trip somebody else works on, the new place says it is the person's own ("Added by you").
      ...(this.trip.shared_with_others || this.trip.role === 'editor' ? { added_by_you: true } : {}),
    };
    day.activities.push(act);
    this.emit('structure');
    const actKey = newIdempotencyKey();
    const bodyOf = (): Parameters<EditorApi['createActivity']>[3] => ({
      name: act.name, lat: act.lat, lng: act.lng, notes: act.notes, time: act.time,
      maps_url: act.maps_url, is_optional: act.is_optional, is_generic: act.is_generic,
      order_index: act.order_index,
      // Sent only when there is one, so a create looks as it did for a place without an address.
      ...(act.address ? { address: act.address } : {}),
    });
    let actBody: Parameters<EditorApi['createActivity']>[3] | undefined;
    const dayRef = this.refOf(day, 'd');
    const createOp: QueueOp = {
      label: tr('editor.op.add', { name: act.name }),
      entry: this.entry(dayRef ? { kind: 'act.create', ref: this.bornHere(act, actKey), dayRef, idem: actKey, body: bodyOf() } : null),
      run: async () => {
        if (!actBody) { actBody = bodyOf(); await this.sameBody(createOp, actBody); }
        const created = await this.api.createActivity(this.tripId(), this.liveId(dest.id), this.liveId(day.id), actBody, {
          idempotencyKey: actKey,
        });
        act.id = String(created.id);
        keepVersion(act, created);
        this.confirmed(act, 'a');
        this.emit('structure');
      },
      onDrop: () => {
        const i = day.activities.indexOf(act);
        if (i >= 0) { day.activities.splice(i, 1); this.emit('structure'); }
      },
    };
    this.ownOps.set(act, [createOp]);
    this.op(createOp);
    return act;
  }

  /**
   * Take back a place that was just added (the Undo of the add-place confirmation row, WP-13). The place leaves the list at
   * once. If its create call has not gone out (offline, or still queued behind other calls) the call is taken out of the queue,
   * so nothing about the place ever reaches the server and no change is left waiting; if it is in flight or already landed, a
   * delete is queued behind it. Returns false when the place is no longer there.
   */
  undoAdd(actKey: string): boolean {
    const loc = this.locate(actKey);
    if (!loc?.act || !loc.day) return false;
    const { dest, day, act } = loc;
    const i = day.activities.indexOf(act);
    day.activities.splice(i, 1);
    const typed = this.pending.get(`act:${actKey}`);
    if (typed?.timer) clearTimeout(typed.timer);
    this.pending.delete(`act:${actKey}`);
    this.because('remove', () => this.emit('structure'));
    const [created, ...behind] = this.ownOps.get(act) ?? [];
    this.ownOps.delete(act);
    if (created && this.queue.cancel(created)) {
      // The add never left, so nothing queued behind it matters either (an edit, a move): take them out too, and drop the days
      // created only to hold the place if they are still unsent and empty.
      for (const op of behind) this.queue.cancel(op);
      this.home.delete(actKey);
      for (const d of [...dest.days]) {
        const op = this.dayOps.get(d);
        if (op && d.activities.length === 0 && d.label === null && isTempId(d.id) && this.queue.cancel(op)) {
          dest.days.splice(dest.days.indexOf(d), 1);
        }
      }
      this.emit('structure');
      return true;
    }
    const ref = this.refOf(act, 'a');
    this.op({
      label: tr('editor.op.delete', { name: act.name }),
      entry: this.entry(ref ? { kind: 'act.delete', ref, version: act.version } : null),
      run: async () => { await this.api.deleteActivity(this.tripId(), this.liveId(dest.id), this.liveId(day.id), this.liveId(act.id), ...versionArg(act)); },
    });
    return true;
  }

  patchActivity(actKey: string, fields: ActivityFields, immediate = false): void {
    const loc = this.locate(actKey);
    if (!loc?.act || !loc.day) return;
    const { act } = loc;
    fields = followRename(act, fields, loc.dest);
    Object.assign(act, fields);
    const touched = Object.keys(fields);
    this.schedule(`act:${actKey}`, touched, (keys) => {
      const ref = this.refOf(act, 'a');
      this.opOf(act, {
        label: tr('editor.op.save', { name: act.name }),
        entry: this.entry(ref ? { kind: 'act.patch', ref, fields: pick(act, keys), version: act.version } : null),
        run: async () => {
          const at = this.home.get(actKey) ?? this.locate(actKey);
          if (!at?.day) throw new SkipOp('deleted');
          const { dest, day } = at;
          const saved = await this.api.updateActivity(this.tripId(), this.liveId(dest.id), this.liveId(day.id), this.liveId(act.id),
            pick(act, keys) as Parameters<EditorApi['updateActivity']>[4], ...versionArg(act));
          keepVersion(act, saved);
          this.track(this.refOf(act, 'a'), act.version);
        },
      });
    }, immediate);
    // Typing in a place changes only that place: its row repaints from its own signal and the event carries the
    // key, so nothing else on the page re-renders. Anything that renumbers the day (option flag) or moves a pin
    // is a general 'field' event, as before.
    if (touched.every((k) => ROW_LOCAL.has(k))) {
      batch(() => { this.rowSignal(actKey).value += 1; this.emit('field', actKey, touched); });
    } else {
      this.emit('field');
    }
  }

  /** Move an activity within its day to `toIndex`. Rapid moves collapse into one reorder call. */
  moveActivity(actKey: string, toIndex: number): void {
    const loc = this.locate(actKey);
    if (!loc?.act || !loc.day) return;
    const { dest, day } = loc;
    const from = day.activities.findIndex((a) => a._key === actKey);
    const moved = moveItem(day.activities, from, toIndex);
    if (moved === day.activities) return;
    // renumber in place: queued ops hold row references
    moved.forEach((a, i) => { a.order_index = i; });
    day.activities = moved;
    this.because('reorder', () => this.emit('structure'));
    if (this.reorderQueued.has(day._key)) {
      // FP-01: the call already waiting sends the order as it is when it runs; its stored copy follows the latest order too.
      const waiting = this.reorderOps.get(day);
      const intent = this.reorderIntent(day);
      if (waiting?.entry && intent) { waiting.entry.intent = intent; void this.outbox?.add(waiting.entry.id, waiting.label, intent); }
      return;
    }
    this.reorderQueued.add(day._key);
    const reorderOp: QueueOp = {
      label: tr('editor.op.saveOrder'),
      entry: this.entry(this.reorderIntent(day)),
      run: async () => {
        this.reorderQueued.delete(day._key);
        this.reorderOps.delete(day);
        if (!this.locate(day._key)) throw new SkipOp('deleted');
        const ids = this.serverMembers(day).map((a) => Number(this.liveId(a.id)));
        // SV-04: the order has its own version (`order_version`), so a label edit of the same day never makes a drag stale.
        const seen = day.order_version;
        await this.api.reorderActivities(this.tripId(), this.liveId(dest.id), this.liveId(day.id), ids, seen, (v) => {
          day.order_version = v;
          const at = this.refOf(day, 'd');
          this.track(at && `o@${at}`, v);
        });
      },
    };
    this.reorderOps.set(day, reorderOp);
    this.op(reorderOp);
  }

  /**
   * The activities the server holds for `day` right now: those here that have no move pending, plus
   * those the user already moved away whose move is not sent yet (they go last: the move closes the gap).
   */
  private serverMembers(day: EDay): EActivity[] {
    const here = day.activities.filter((a) => {
      const h = this.home.get(a._key);
      return !h || h.day === day;
    });
    const gone = [...this.home.values()].filter((h) => h.day === day && !day.activities.includes(h.act)).map((h) => h.act);
    return [...here, ...gone];
  }

  private holdHome(act: EActivity, dest: EDest, day: EDay): void {
    const h = this.home.get(act._key);
    if (h) h.pending += 1;
    else this.home.set(act._key, { act, dest, day, pending: 1 });
  }

  private releaseHome(actKey: string, nowOn?: { dest: EDest; day: EDay }): void {
    const h = this.home.get(actKey);
    if (!h) return;
    if (nowOn) { h.dest = nowOn.dest; h.day = nowOn.day; }
    h.pending -= 1;
    if (h.pending <= 0) this.home.delete(actKey);
  }

  /**
   * Move an activity to another day (of any city of the trip), landing at `toIndex` there (default:
   * last). Shown at once; "Undo" puts it back; the call is sent when the undo window closes and the
   * move is reverted locally if the server refuses it. Both days are renumbered. Returns false when
   * nothing moved (unknown rows, same day).
   */
  moveActivityToDay(actKey: string, targetDayKey: string, toIndex?: number, opts?: MoveOptions): boolean {
    const loc = this.locate(actKey);
    const target = this.locate(targetDayKey);
    if (!loc?.act || !loc.day || !target?.day || target.day === loc.day) return false;
    const { dest: fromDest, day: fromDay, act } = loc;
    const { dest: toDest, day: toDay } = target;
    const fromIndex = fromDay.activities.indexOf(act);

    this.holdHome(act, fromDest, fromDay);
    fromDay.activities.splice(fromIndex, 1);
    const at = Math.max(0, Math.min(toDay.activities.length, toIndex ?? toDay.activities.length));
    toDay.activities.splice(at, 0, act);
    // renumber in place: queued ops and views hold row references
    fromDay.activities.forEach((a, i) => { a.order_index = i; });
    toDay.activities.forEach((a, i) => { a.order_index = i; });
    this.emit('structure');

    const undoMove = (): void => {
      // undo: back where it was, if it is still where we put it
      const i = toDay.activities.indexOf(act);
      if (i >= 0) toDay.activities.splice(i, 1);
      fromDay.activities.splice(Math.min(fromIndex, fromDay.activities.length), 0, act);
      fromDay.activities.forEach((a, k) => { a.order_index = k; });
      toDay.activities.forEach((a, k) => { a.order_index = k; });
      this.releaseHome(actKey);
      this.emit('structure');
    };
    const sendMove = (): void => {
      const ref = this.refOf(act, 'a');
      const toDayRef = this.refOf(toDay, 'd');
      const at = toDay.activities.indexOf(act);
      this.opOf(act, {
        label: tr('editor.op.move', { name: act.name }),
        entry: this.entry(ref && toDayRef ? { kind: 'act.move', ref, toDayRef, ...(at >= 0 ? { index: at } : {}) } : null),
        run: async () => {
          try {
            const index = toDay.activities.indexOf(act);
            await this.api.moveActivityToDay(
              this.tripId(), this.liveId(fromDest.id), this.liveId(fromDay.id), this.liveId(act.id),
              Number(this.liveId(toDay.id)), index >= 0 ? index : undefined,
            );
          } catch (err) {
            // Nothing landed on the server (or the row is gone): the entry stays on the server's day.
            // A transient error is retried by the queue with this same op, so keep the entry then.
            if (err instanceof SkipOp) this.releaseHome(actKey);
            throw err;
          }
          this.releaseHome(actKey, { dest: toDest, day: toDay });
        },
        onDrop: () => {
          // The server refused for good: show the place where the server still has it.
          const i = toDay.activities.indexOf(act);
          if (i >= 0) toDay.activities.splice(i, 1);
          if (!fromDay.activities.includes(act)) fromDay.activities.splice(Math.min(fromIndex, fromDay.activities.length), 0, act);
          fromDay.activities.forEach((a, k) => { a.order_index = k; });
          toDay.activities.forEach((a, k) => { a.order_index = k; });
          this.releaseHome(actKey);
          this.emit('structure');
        },
      });
    };
    // `silent`: the caller offers its own way back (WP-13's confirmation row), so there is no second Undo bar and the move is
    // sent now instead of when an undo window closes.
    if (opts?.silent) sendMove();
    else this.deferDelete(act.name, undoMove, sendMove, 'moved');
    return true;
  }

  /** Same as moveActivityToDay for a calendar date of the activity's city (creating the day when it only exists as a chip). */
  moveActivityToDate(actKey: string, date: string, toIndex?: number, opts?: MoveOptions): boolean {
    const loc = this.locate(actKey);
    if (!loc?.act) return false;
    const day = this.ensureDay(loc.dest._key, date);
    return day ? this.moveActivityToDay(actKey, day._key, toIndex, opts) : false;
  }

  removeActivity(actKey: string): void {
    const loc = this.locate(actKey);
    if (!loc?.act || !loc.day) return;
    const { dest, day, act } = loc;
    const i = day.activities.indexOf(act);
    day.activities.splice(i, 1);
    this.because('remove', () => this.emit('structure'));
    this.deferDelete(act.name, () => {
      day.activities.splice(Math.min(i, day.activities.length), 0, act);
      this.emit('structure');
    }, () => {
      const ref = this.refOf(act, 'a');
      this.op({
        label: tr('editor.op.delete', { name: act.name }),
        entry: this.entry(ref ? { kind: 'act.delete', ref, version: act.version } : null),
        run: async () => { await this.api.deleteActivity(this.tripId(), this.liveId(dest.id), this.liveId(day.id), this.liveId(act.id), ...versionArg(act)); },
      });
    });
  }

  // ---- place bank: ideas without a day (0039, docs/design/PLACE-BANK.md) ------------------------------------------

  /** The idea with this client key, or undefined. */
  idea(key: string): EBankPlace | undefined {
    return this.trip.bank.find((b) => b._key === key);
  }

  /**
   * The ideas shown in the city `destKey` (0043): those of that city and those of the whole trip (no city), in the order
   * they were added. A city that is not in the trip shows only the ideas of the whole trip.
   */
  ideasFor(destKey: string): EBankPlace[] {
    return this.trip.bank.filter((b) => !b._dest || b._dest === destKey);
  }

  /** The server id of an idea's city when the call is sent: null for the whole trip, or for a city not saved yet. */
  private cityId(idea: EBankPlace): number | null {
    const dest = idea._dest ? this.dest(idea._dest) : undefined;
    return dest && !isTempId(dest.id) ? Number(dest.id) : null;
  }

  /** The ref of an idea's city for the outbox (null = the whole trip, undefined = unknown, the change then stays in the tab). */
  private cityRef(destKey: string | null | undefined): RowRef | null | undefined {
    if (!destKey) return null;
    const dest = this.dest(destKey);
    return dest ? this.refOf(dest, 'c') ?? undefined : null;
  }

  /** The idea a ref names (`b#<id>`, or `n:<key>` for one saved on this device and not confirmed yet). */
  private findIdea(ref: RowRef): EBankPlace | undefined {
    if (ref.startsWith('n:')) {
      const row = this.byNewRef.get(ref) as EBankPlace | undefined;
      return row && this.trip.bank.includes(row) ? row : undefined;
    }
    return ref.startsWith('b#') ? this.trip.bank.find((b) => b.id === ref.slice(2)) : undefined;
  }

  /**
   * Save a place as an idea of the trip, without a day. It shows at once (optimistic) and its create goes through the queue
   * and the outbox with an Idempotency-Key, like a place added to a day.
   */
  addBankPlace(data: { name: string; lat?: number | null; lng?: number | null; notes?: string | null; maps_url?: string | null; destKey?: string | null }): EBankPlace {
    const idea: EBankPlace = {
      _key: newKey('b'), id: newTempId(), name: data.name, lat: data.lat ?? null, lng: data.lng ?? null,
      notes: data.notes ?? null, maps_url: data.maps_url ?? null,
      ...(data.destKey && this.dest(data.destKey) ? { _dest: data.destKey } : {}),
    };
    this.trip.bank.push(idea);
    this.emit('structure');
    const idem = newIdempotencyKey();
    const plain = { name: idea.name, lat: data.lat ?? null, lng: data.lng ?? null, notes: idea.notes, maps_url: idea.maps_url };
    // An idea of a city (0043) names it; an idea of the whole trip sends the body it always did.
    const bodyOf = (): Parameters<EditorApi['createBankPlace']>[1] => (idea._dest ? { ...plain, destination_id: this.cityId(idea) } : plain);
    const destRef = this.cityRef(idea._dest);
    let body: Parameters<EditorApi['createBankPlace']>[1] | undefined;
    const createOp: QueueOp = {
      label: tr('editor.op.add', { name: idea.name }),
      entry: this.entry(destRef === undefined ? null : { kind: 'bank.create', ref: this.bornHere(idea, idem), idem, body: bodyOf(), ...(destRef ? { destRef } : {}) }),
      run: async () => {
        // The body is taken once (its city may have got its id since) and every retry sends it with the same key.
        if (!body) { body = bodyOf(); await this.sameBody(createOp, body); }
        const created = await this.api.createBankPlace(this.tripId(), body, { idempotencyKey: idem });
        idea.id = String(created.id);
        keepVersion(idea, created);
        this.confirmed(idea, 'b');
        this.emit('structure');
      },
      onDrop: () => {
        const i = this.trip.bank.indexOf(idea);
        if (i >= 0) { this.trip.bank.splice(i, 1); this.emit('structure'); }
      },
    };
    this.bankOps.set(idea, createOp);
    this.op(createOp);
    return idea;
  }

  /**
   * Edit an idea (its name, its notes) without giving it a day. Shown at once; one PATCH is queued with the fields and the
   * idea's version as If-Match (outbox intent `bank.patch`), and the version the server answers is kept for what follows.
   * False when the idea is not in the bank or nothing changed. A refusal is shown like any refused save (the store does not
   * guess the server's value).
   */
  patchBankPlace(key: string, fields: { name?: string; notes?: string | null; dest?: string | null }): boolean {
    const idea = this.idea(key);
    if (!idea) return false;
    // The city the add used for the link: the idea's own, else the only one (an idea of the whole trip, 0043).
    const ideaCity = idea._dest ? this.dest(idea._dest) : this.trip.destinations.length === 1 ? this.trip.destinations[0] : undefined;
    const renamed = followRename(idea, fields as { name?: string; notes?: string | null; dest?: string | null; maps_url?: string | null }, ideaCity);
    const keys = (['name', 'notes', 'maps_url'] as const).filter((k) => renamed[k] !== undefined && renamed[k] !== idea[k]);
    // 0043: the city, by its client key (null = the whole trip); an unknown city is the whole trip.
    const dest = fields.dest === undefined ? undefined : fields.dest && this.dest(fields.dest) ? fields.dest : null;
    const moved = dest !== undefined && dest !== (idea._dest ?? null);
    if (keys.length === 0 && !moved) return false;
    Object.assign(idea, pick(renamed, keys));
    if (moved) idea._dest = dest;
    this.emit('structure');
    const plain = pick(idea, keys);
    const ref = this.refOf(idea, 'b');
    const destRef = moved ? this.cityRef(dest) : null;
    this.op({
      label: tr('editor.op.save', { name: idea.name }),
      entry: this.entry(ref && destRef !== undefined ? { kind: 'bank.patch', ref, fields: plain, version: idea.version, ...(moved ? { destRef } : {}) } : null),
      run: async () => {
        if (!this.trip.bank.includes(idea)) throw new SkipOp('deleted');
        const body = moved ? { ...plain, destination_id: this.cityId(idea) } : plain;
        const saved = await this.api.updateBankPlace(this.tripId(), this.liveId(idea.id), body as Parameters<EditorApi['updateBankPlace']>[2], idea.version);
        keepVersion(idea, saved);
        this.track(this.refOf(idea, 'b'), idea.version);
      },
    });
    return true;
  }

  /**
   * Take an idea out of the bank. It leaves the list at once and the Undo bar can bring it back; when the window closes the
   * delete is queued (If-Match with the idea's version), or, for an idea whose create never left, the create is taken back.
   */
  removeBankPlace(key: string): boolean {
    const idea = this.idea(key);
    if (!idea) return false;
    const i = this.trip.bank.indexOf(idea);
    this.trip.bank.splice(i, 1);
    this.because('remove', () => this.emit('structure'));
    this.deferDelete(idea.name, () => {
      this.trip.bank.splice(Math.min(i, this.trip.bank.length), 0, idea);
      this.emit('structure');
    }, () => {
      const created = this.bankOps.get(idea);
      if (created && this.queue.cancel(created)) return; // never reached the server: nothing to delete
      const ref = this.refOf(idea, 'b');
      this.op({
        label: tr('editor.op.delete', { name: idea.name }),
        entry: this.entry(ref ? { kind: 'bank.delete', ref, version: idea.version } : null),
        run: async () => { await this.api.deleteBankPlace(this.tripId(), this.liveId(idea.id), ...versionArg(idea)); },
      });
    });
    return true;
  }

  /**
   * Give an idea a day: it leaves the bank and becomes the last place of `date` in the city (the day is created when it has
   * none yet), at once on screen. One call does both on the server (POST /bank/:id/schedule, If-Match with the idea's version,
   * Idempotency-Key); a refusal puts the idea back in the bank and takes the place off the day.
   */
  scheduleBankPlace(key: string, destKey: string, date: string): EActivity | null {
    const idea = this.idea(key);
    const dest = this.dest(destKey);
    if (!idea || !dest) return null;
    const day = this.ensureDay(destKey, date);
    if (!day) return null;
    const at = this.trip.bank.indexOf(idea);
    this.trip.bank.splice(at, 1);
    const { act, op } = this.scheduleOp(idea, day, at);
    day.activities.push(act);
    this.emit('structure');
    this.op(op);
    return act;
  }

  /**
   * "Spread over the days" (round 5): every idea of `plan` goes to its day at once, with one undo window for all of them.
   * The days are created now (an empty day is harmless); the calls that move the ideas wait for the window to close, and any
   * other change closes it first, so nothing queued can run before the places it relies on. Undo puts every idea back where
   * it was and takes out the days made only for them that have not been sent. Returns how many ideas moved.
   */
  spreadBankPlaces(destKey: string, plan: ReadonlyArray<{ key: string; date: string }>): number {
    const dest = this.dest(destKey);
    if (!dest) return 0;
    const moved: Array<{ idea: EBankPlace; at: number; day: EDay; act: EActivity; op: QueueOp }> = [];
    for (const { key, date } of plan) {
      const idea = this.idea(key);
      const day = idea ? this.ensureDay(destKey, date) : null;
      if (!idea || !day) continue;
      const at = this.trip.bank.indexOf(idea);
      this.trip.bank.splice(at, 1);
      const { act, op } = this.scheduleOp(idea, day, at);
      day.activities.push(act);
      moved.push({ idea, at, day, act, op });
    }
    if (moved.length === 0) return 0;
    this.emit('structure');
    this.deferDelete(plural('editor.count.places', moved.length), () => {
      for (const m of [...moved].reverse()) {
        const i = m.day.activities.indexOf(m.act);
        if (i >= 0) m.day.activities.splice(i, 1);
        this.ownOps.delete(m.act);
        if (!this.trip.bank.includes(m.idea)) this.trip.bank.splice(Math.min(m.at, this.trip.bank.length), 0, m.idea);
      }
      for (const day of new Set(moved.map((m) => m.day))) {
        const op = this.dayOps.get(day);
        if (op && day.activities.length === 0 && day.label === null && isTempId(day.id) && this.queue.cancel(op)) {
          dest.days.splice(dest.days.indexOf(day), 1);
        }
      }
      this.emit('structure');
    }, () => { for (const m of moved) this.queue.enqueue(m.op); }, 'spread');
    return moved.length;
  }

  /** The place an idea becomes on `day` and the call that moves it there (not queued yet). `at` is where the idea was. */
  private scheduleOp(idea: EBankPlace, day: EDay, at: number): { act: EActivity; op: QueueOp } {
    const act = this.placeFromIdea(idea, day);
    const idem = newIdempotencyKey();
    const ideaRef = this.refOf(idea, 'b');
    const dayRef = this.refOf(day, 'd');
    this.bornHere(act, idem);
    const scheduleOp: QueueOp = {
      label: tr('editor.op.schedule', { name: idea.name, date: day.date }),
      entry: this.entry(ideaRef && dayRef ? { kind: 'bank.schedule', ref: ideaRef, dayRef, idem, version: idea.version } : null),
      run: async () => {
        const placed = await this.api.scheduleBankPlace(this.tripId(), this.liveId(idea.id), Number(this.liveId(day.id)), {
          version: idea.version, idempotencyKey: idem,
        });
        act.id = String(placed.id);
        act.order_index = placed.order_index ?? act.order_index;
        keepVersion(act, placed);
        this.confirmed(act, 'a');
        this.emit('structure');
      },
      onDrop: () => {
        const i = day.activities.indexOf(act);
        if (i >= 0) day.activities.splice(i, 1);
        if (!this.trip.bank.includes(idea)) this.trip.bank.splice(Math.min(at, this.trip.bank.length), 0, idea);
        this.emit('structure');
      },
    };
    this.ownOps.set(act, [scheduleOp]);
    return { act, op: scheduleOp };
  }

  /**
   * Put a place of a day back among the ideas (round 5): it leaves the day and shows in the bank at once, with an undo
   * window; then one atomic call (POST .../to-bank, If-Match with the place's version, Idempotency-Key) deletes the place
   * and creates the idea. What only a place of a day has (time, order, flags) does not go to the bank. The idea is of the
   * place's city. Null when the place is not in a day.
   */
  moveActivityToBank(actKey: string): EBankPlace | null {
    const loc = this.locate(actKey);
    if (!loc?.act || !loc.day) return null;
    const { dest, day, act } = loc;
    const at = day.activities.indexOf(act);
    day.activities.splice(at, 1);
    const idea: EBankPlace = {
      _key: newKey('b'), id: newTempId(), name: act.name, lat: (act.lat as EBankPlace['lat']) ?? null, lng: (act.lng as EBankPlace['lng']) ?? null,
      notes: act.notes ?? null, maps_url: act.maps_url ?? null, _dest: dest._key,
    };
    this.trip.bank.push(idea);
    this.because('remove', () => this.emit('structure'));
    const idem = newIdempotencyKey();
    this.deferDelete(act.name, () => {
      const k = this.trip.bank.indexOf(idea);
      if (k >= 0) this.trip.bank.splice(k, 1);
      day.activities.splice(Math.min(at, day.activities.length), 0, act);
      this.emit('structure');
    }, () => {
      const ref = this.refOf(act, 'a');
      const ideaRef = this.bornHere(idea, idem);
      const server = this.home.get(act._key) ?? { dest, day };
      this.op({
        label: tr('editor.op.toBank', { name: act.name }),
        entry: this.entry(ref ? { kind: 'act.toBank', ref, ideaRef, idem, version: act.version } : null),
        run: async () => {
          const saved = await this.api.unscheduleActivity(this.tripId(), this.liveId(server.dest.id), this.liveId(server.day.id), this.liveId(act.id), {
            version: act.version, idempotencyKey: idem,
          });
          idea.id = String(saved.id);
          keepVersion(idea, saved);
          this.confirmed(idea, 'b');
          this.emit('structure');
        },
        onDrop: () => {
          const k = this.trip.bank.indexOf(idea);
          if (k >= 0) this.trip.bank.splice(k, 1);
          if (!this.locate(act._key)) day.activities.splice(Math.min(at, day.activities.length), 0, act);
          this.emit('structure');
        },
      });
    }, 'toBank');
    return idea;
  }

  /** The place an idea becomes on `day` (shown until the server answers with its own row). */
  private placeFromIdea(idea: EBankPlace, day: EDay): EActivity {
    return {
      _key: newKey('a'), id: newTempId(), name: idea.name,
      lat: (idea.lat as EActivity['lat']) ?? null, lng: (idea.lng as EActivity['lng']) ?? null,
      notes: idea.notes, time: null, maps_url: idea.maps_url, is_optional: false, is_generic: false,
      order_index: nextOrderIndex(day.activities),
      ...(this.trip.shared_with_others || this.trip.role === 'editor' ? { added_by_you: true } : {}),
    };
  }

  // ---- deferred delete + undo ----------------------------------------------------------------

  deferDelete(label: string, undo: () => void, commit: () => void, verb?: UndoVerb, ms: number = this.undoMs): void {
    const held = this.undoHeld;
    this.commitDelete(); // one undo window at a time: the previous delete is final now
    this.undoHeld = held; // the user's finger or focus is still on the bar
    this.lastDelete = { label, verb, undo, commit, ms, timer: null };
    if (!this.undoHeld) this.lastDelete.timer = setTimeout(() => this.commitDelete(), ms);
    this.emitUndo(verb ? { label, verb } : { label });
  }

  /**
   * Pause (true) or resume (false) the undo window while the user is on the undo bar. Resuming starts the
   * window again in full, so a user who just touched the bar is never left with a sliver of time.
   */
  holdUndo(held: boolean): void {
    this.undoHeld = held;
    const d = this.lastDelete;
    if (!d) return;
    if (d.timer) { clearTimeout(d.timer); d.timer = null; }
    if (!held) d.timer = setTimeout(() => this.commitDelete(), d.ms);
  }

  /** Make the pending delete final (sends the DELETE). */
  commitDelete(): void {
    const d = this.lastDelete;
    if (!d) return;
    if (d.timer) clearTimeout(d.timer);
    this.lastDelete = null;
    this.undoHeld = false;
    d.commit();
    this.emitUndo(null);
  }

  /** Undo the last delete, if its window is still open. */
  undoDelete(): boolean {
    const d = this.lastDelete;
    if (!d) return false;
    if (d.timer) clearTimeout(d.timer);
    this.lastDelete = null;
    this.undoHeld = false;
    this.because('restore', () => d.undo());
    this.emitUndo(null);
    return true;
  }

  // ---- changes kept on this device, sent again after a reload (FP-01) -------------------------------------

  /** The row a ref names in the trip on screen (a row added on this device is found by its key until it is confirmed). */
  private findRef(ref: RowRef): Located | null {
    if (ref.startsWith('n:')) {
      const row = this.byNewRef.get(ref);
      return row ? this.locate(row._key) : null;
    }
    const type = ref[0];
    const id = ref.slice(2);
    for (const dest of this.trip.destinations) {
      if (type === 'c' && dest.id === id) return { dest };
      for (const day of dest.days) {
        if (type === 'd' && day.id === id) return { dest, day };
        if (type === 'a') for (const act of day.activities) if (act.id === id) return { dest, day, act };
      }
    }
    return null;
  }

  private adopt(row: EDest | EDay | EActivity | EBankPlace, ref: RowRef): void {
    this.newRefs.set(row, ref);
    this.byNewRef.set(ref, row);
  }

  /**
   * Show the changes this device kept for the trip (a tab closed or discarded before they reached the server) on the trip
   * just read, and queue them again, first and in their order. Each change is based on the version of the row it was made
   * on, not on the version just read: if somebody else saved the row in between, the server refuses it (409) and the editor
   * shows a conflict instead of writing over their save. A change whose row is gone is not sent and is listed.
   */
  replayOutbox(entries: readonly OutboxEntry[]): { replayed: number; gone: string[] } {
    const ops: QueueOp[] = [];
    const gone: string[] = [];
    const based = new Set<string>();
    const base = (row: string | null, version: number | undefined, apply: (v: number) => void): void => {
      if (!row || based.has(row)) return;
      based.add(row);
      if (version !== undefined) apply(version);
    };
    const queued = this.queue.entryIds();
    for (const e of entries) {
      if (queued.has(e.id)) continue; // made on this page while the outbox was being read: already in the queue
      const built = this.replayOne(e, base);
      if (built === 'gone') gone.push(e.label);
      if (built === 'gone' || built === null) { void this.outbox?.remove(e.id); continue; }
      ops.push({ ...built, label: e.label, entry: { id: e.id, intent: e.intent } });
    }
    if (ops.length > 0 || gone.length > 0) {
      this.resortDestinations();
      this.emit('structure');
      this.emit('trip');
    }
    this.queue.enqueueStored(ops);
    return { replayed: ops.length, gone };
  }

  private replayOne(e: OutboxEntry, base: (row: string | null, version: number | undefined, apply: (v: number) => void) => void): Omit<QueueOp, 'label'> | 'gone' | null {
    const i = e.intent;
    const api = this.api;
    const row = versionRow(i);
    switch (i.kind) {
      case 'trip.patch': {
        Object.assign(this.trip, i.fields);
        base(row, i.version, (v) => { this.trip.version = v; });
        return {
          run: async () => {
            const res = await api.updateTrip(this.tripId(), i.fields as Parameters<EditorApi['updateTrip']>[1], ...versionArg(this.trip));
            keepVersion(this.trip, res);
            this.track('t', this.trip.version);
          },
        };
      }
      case 'dest.create': {
        let dest = this.byNewRef.get(i.ref) as EDest | undefined;
        if (!dest) {
          const b = i.body as Partial<EDest>;
          dest = {
            _key: newKey('c'), id: newTempId(), trip_id: this.trip.id,
            city_name: String(b.city_name ?? ''), country: String(b.country ?? ''),
            start_date: b.start_date ?? null, end_date: b.end_date ?? null, lat: b.lat ?? null, lng: b.lng ?? null,
            zoom_level: b.zoom_level ?? DEFAULT_ZOOM, order_index: b.order_index ?? nextOrderIndex(this.trip.destinations),
            days: [], hotel: null,
          } as EDest;
          this.trip.destinations.push(dest);
          this.adopt(dest, i.ref);
        }
        const d = dest;
        return {
          run: async () => {
            const created = await api.createDestination(this.tripId(), i.body as Parameters<EditorApi['createDestination']>[1], { idempotencyKey: i.idem });
            d.id = String(created.id);
            keepVersion(d, created);
            // The addition had reached the server before the tab went away: the trip just read has it too. Keep one.
            const twin = this.trip.destinations.find((x) => x !== d && x.id === d.id);
            if (twin) {
              d.days = [...twin.days.filter((td) => !d.days.some((od) => od.id === td.id)), ...d.days];
              d.hotel ??= twin.hotel;
              this.trip.destinations.splice(this.trip.destinations.indexOf(twin), 1);
            }
            this.confirmed(d, 'c');
            this.persistedOrder.set(d._key, d.order_index);
            this.emit('structure');
          },
          onDrop: () => this.dropDestination(d._key),
        };
      }
      case 'dest.patch': {
        const dest = this.findRef(i.ref)?.dest;
        if (!dest) return 'gone';
        Object.assign(dest, i.fields);
        base(row, i.version, (v) => { dest.version = v; });
        return {
          run: async () => {
            if (!this.dest(dest._key)) throw new SkipOp('deleted');
            const saved = await api.updateDestination(this.tripId(), this.liveId(dest.id), i.fields as Parameters<EditorApi['updateDestination']>[2], ...versionArg(dest));
            keepVersion(dest, saved);
            if ('order_index' in i.fields) this.persistedOrder.set(dest._key, Number(i.fields['order_index']));
            this.track(this.refOf(dest, 'c'), dest.version);
          },
        };
      }
      case 'dest.delete': {
        const dest = this.findRef(i.ref)?.dest;
        if (!dest) return null; // already gone: nothing to delete
        this.trip.destinations.splice(this.trip.destinations.indexOf(dest), 1);
        base(row, i.version, (v) => { dest.version = v; });
        return { run: async () => { await api.deleteDestination(this.tripId(), this.liveId(dest.id), ...versionArg(dest)); } };
      }
      case 'day.create': {
        const dest = this.findRef(i.destRef)?.dest;
        if (!dest) return 'gone';
        let day = this.byNewRef.get(i.ref) as EDay | undefined;
        if (!day) {
          const b = i.body as Partial<EDay>;
          day = { _key: newKey('d'), id: newTempId(), date: String(b.date ?? ''), label: b.label ?? null, color_hex: b.color_hex ?? null, order_index: b.order_index ?? nextOrderIndex(dest.days), activities: [] } as EDay;
          dest.days.push(day);
          dest.days.sort((a, b2) => a.date.localeCompare(b2.date) || a.order_index - b2.order_index);
          this.adopt(day, i.ref);
        }
        const y = day;
        return {
          run: async () => {
            const at = this.locate(y._key);
            if (!at) throw new SkipOp('deleted');
            const created = await api.createDay(this.tripId(), this.liveId(at.dest.id), i.body as Parameters<EditorApi['createDay']>[2], { idempotencyKey: i.idem });
            y.id = String(created.id);
            keepVersion(y, created);
            const twin = at.dest.days.find((x) => x !== y && x.id === y.id);
            if (twin) {
              y.activities = [...twin.activities.filter((ta) => !y.activities.some((oa) => oa.id === ta.id)), ...y.activities];
              at.dest.days.splice(at.dest.days.indexOf(twin), 1);
            }
            this.confirmed(y, 'd');
            this.emit('structure');
          },
          onDrop: () => {
            const at = this.locate(y._key);
            if (at?.day) { at.dest.days.splice(at.dest.days.indexOf(at.day), 1); this.emit('structure'); }
          },
        };
      }
      case 'day.patch': {
        const loc = this.findRef(i.ref);
        const day = loc?.day;
        if (!loc || !day) return 'gone';
        Object.assign(day, i.fields);
        base(row, i.version, (v) => { day.version = v; });
        return {
          run: async () => {
            const at = this.locate(day._key);
            if (!at) throw new SkipOp('deleted');
            const saved = await api.updateDay(this.tripId(), this.liveId(at.dest.id), this.liveId(day.id), i.fields as Parameters<EditorApi['updateDay']>[3], ...versionArg(day));
            keepVersion(day, saved);
            this.track(this.refOf(day, 'd'), day.version);
          },
        };
      }
      case 'hotel.upsert': {
        const dest = this.findRef(i.destRef)?.dest;
        if (!dest) return 'gone';
        const body = i.body as ReturnType<typeof hotelBody>;
        const hotel: EHotel = dest.hotel ?? { _key: newKey('h'), id: newTempId(), name: String(body.name ?? ''), lat: null, lng: null, check_in_date: null, check_out_date: null, url: null };
        Object.assign(hotel, body);
        dest.hotel = hotel;
        base(row, i.version, (v) => { hotel.version = v; });
        return {
          run: async () => {
            if (!this.dest(dest._key) || dest.hotel !== hotel) throw new SkipOp('gone');
            const saved = await api.upsertHotel(this.tripId(), this.liveId(dest.id), body, ...versionArg(hotel));
            if (isTempId(hotel.id)) hotel.id = String(saved.id);
            keepVersion(hotel, saved);
            const at = this.refOf(dest, 'c');
            this.track(at && `h@${at}`, hotel.version);
          },
        };
      }
      case 'hotel.delete': {
        const dest = this.findRef(i.destRef)?.dest;
        const hotel = dest?.hotel;
        if (!dest || !hotel) return null; // no hotel there any more: nothing to delete
        dest.hotel = null;
        base(row, i.version, (v) => { hotel.version = v; });
        return {
          run: async () => {
            if (isTempId(hotel.id)) throw new SkipOp('unsaved');
            await api.deleteHotel(this.tripId(), this.liveId(dest.id), ...versionArg(hotel));
          },
        };
      }
      case 'act.create': {
        const origin = this.findRef(i.dayRef);
        const day = origin?.day;
        if (!origin || !day) return 'gone';
        let act = this.byNewRef.get(i.ref) as EActivity | undefined;
        if (!act) {
          const b = i.body as Partial<EActivity>;
          act = {
            _key: newKey('a'), id: newTempId(), name: String(b.name ?? ''), lat: b.lat ?? null, lng: b.lng ?? null,
            notes: b.notes ?? null, time: b.time ?? null, maps_url: b.maps_url ?? null, is_optional: b.is_optional ?? false,
            is_generic: b.is_generic ?? false, order_index: b.order_index ?? nextOrderIndex(day.activities),
          } as EActivity;
          day.activities.push(act);
          this.adopt(act, i.ref);
        }
        const a = act;
        return {
          run: async () => {
            // Review round 3, item 3: a stored add may have reached the server before the tab went away (its answer was
            // lost), so it is sent again with its Idempotency-Key even when the place was removed since (a stored delete
            // replayed after it, or a removal on this page): the delete queued behind it then has the server's id and
            // the version the create answers for its If-Match. Skipping it left that place on the server, and the delete
            // was skipped too, for want of an id.
            const found = this.home.get(a._key) ?? this.locate(a._key);
            const at = found?.day ? { dest: found.dest, day: found.day } : { dest: origin.dest, day };
            const created = await api.createActivity(this.tripId(), this.liveId(at.dest.id), this.liveId(at.day.id), i.body as Parameters<EditorApi['createActivity']>[3], { idempotencyKey: i.idem });
            a.id = String(created.id);
            keepVersion(a, created);
            for (const d of this.trip.destinations) for (const dy of d.days) {
              const twin = dy.activities.find((x) => x !== a && x.id === a.id);
              if (twin) dy.activities.splice(dy.activities.indexOf(twin), 1);
            }
            this.confirmed(a, 'a');
            this.emit('structure');
          },
          onDrop: () => {
            const at = this.locate(a._key);
            if (at?.day) { at.day.activities.splice(at.day.activities.indexOf(a), 1); this.emit('structure'); }
          },
        };
      }
      case 'act.patch': {
        const act = this.findRef(i.ref)?.act;
        if (!act) return 'gone';
        Object.assign(act, i.fields);
        base(row, i.version, (v) => { act.version = v; });
        return {
          run: async () => {
            const at = this.home.get(act._key) ?? this.locate(act._key);
            if (!at?.day) throw new SkipOp('deleted');
            const saved = await api.updateActivity(this.tripId(), this.liveId(at.dest.id), this.liveId(at.day.id), this.liveId(act.id),
              i.fields as Parameters<EditorApi['updateActivity']>[4], ...versionArg(act));
            keepVersion(act, saved);
            this.track(this.refOf(act, 'a'), act.version);
          },
        };
      }
      case 'act.delete': {
        const loc = this.findRef(i.ref);
        const act = loc?.act;
        if (!loc?.day || !act) return null; // already gone
        loc.day.activities.splice(loc.day.activities.indexOf(act), 1);
        base(row, i.version, (v) => { act.version = v; });
        const at = this.home.get(act._key) ?? { dest: loc.dest, day: loc.day };
        return { run: async () => { await api.deleteActivity(this.tripId(), this.liveId(at.dest.id), this.liveId(at.day.id), this.liveId(act.id), ...versionArg(act)); } };
      }
      case 'act.move': {
        const from = this.findRef(i.ref);
        const to = this.findRef(i.toDayRef);
        const act = from?.act;
        if (!from?.day || !act || !to?.day) return 'gone';
        if (from.day === to.day) return null; // the move had reached the server: the trip just read shows it there
        const { dest: fromDest, day: fromDay } = from;
        const { dest: toDest, day: toDay } = to;
        const fromIndex = fromDay.activities.indexOf(act);
        this.holdHome(act, fromDest, fromDay);
        fromDay.activities.splice(fromIndex, 1);
        toDay.activities.splice(Math.max(0, Math.min(toDay.activities.length, i.index ?? toDay.activities.length)), 0, act);
        fromDay.activities.forEach((a, k) => { a.order_index = k; });
        toDay.activities.forEach((a, k) => { a.order_index = k; });
        return {
          run: async () => {
            try {
              const index = toDay.activities.indexOf(act);
              await api.moveActivityToDay(this.tripId(), this.liveId(fromDest.id), this.liveId(fromDay.id), this.liveId(act.id), Number(this.liveId(toDay.id)), index >= 0 ? index : undefined);
            } catch (err) {
              if (err instanceof SkipOp) this.releaseHome(act._key);
              throw err;
            }
            this.releaseHome(act._key, { dest: toDest, day: toDay });
          },
          onDrop: () => {
            const k = toDay.activities.indexOf(act);
            if (k >= 0) toDay.activities.splice(k, 1);
            if (!fromDay.activities.includes(act)) fromDay.activities.splice(Math.min(fromIndex, fromDay.activities.length), 0, act);
            fromDay.activities.forEach((a, n) => { a.order_index = n; });
            toDay.activities.forEach((a, n) => { a.order_index = n; });
            this.releaseHome(act._key);
            this.emit('structure');
          },
        };
      }
      case 'day.reorder': {
        const loc = this.findRef(i.dayRef);
        const day = loc?.day;
        if (!loc || !day) return 'gone';
        const listed = i.order.map((r) => this.findRef(r)?.act).filter((a): a is EActivity => !!a && day.activities.includes(a));
        day.activities = [...listed, ...day.activities.filter((a) => !listed.includes(a))];
        day.activities.forEach((a, k) => { a.order_index = k; });
        base(row, i.version, (v) => { day.order_version = v; });
        return {
          run: async () => {
            const at = this.locate(day._key);
            if (!at) throw new SkipOp('deleted');
            const ids = this.serverMembers(day).map((a) => Number(this.liveId(a.id)));
            await api.reorderActivities(this.tripId(), this.liveId(at.dest.id), this.liveId(day.id), ids, day.order_version, (v) => {
              day.order_version = v;
              const ref = this.refOf(day, 'd');
              this.track(ref && `o@${ref}`, v);
            });
          },
        };
      }
      case 'bank.create': {
        let idea = this.byNewRef.get(i.ref) as EBankPlace | undefined;
        if (!idea) {
          const b = i.body as Partial<EBankPlace>;
          idea = { _key: newKey('b'), id: newTempId(), name: String(b.name ?? ''), lat: b.lat ?? null, lng: b.lng ?? null, notes: b.notes ?? null, maps_url: b.maps_url ?? null };
          if (i.destRef) idea._dest = this.findRef(i.destRef)?.dest._key ?? null;
          this.trip.bank.push(idea);
          this.adopt(idea, i.ref);
        }
        const idea2 = idea;
        // A city that had no server id when the idea was kept is named now that it has one (the stored body is updated
        // first, so a resend after another reload sends the same body with the same key).
        const needsCity = Boolean(i.destRef) && (i.body as { destination_id?: unknown }).destination_id == null;
        return {
          run: async () => {
            if (needsCity && this.cityId(idea2) !== null) {
              i.body = { ...i.body, destination_id: this.cityId(idea2) };
              await this.outbox?.add(e.id, e.label, i);
            }
            const created = await api.createBankPlace(this.tripId(), i.body as Parameters<EditorApi['createBankPlace']>[1], { idempotencyKey: i.idem });
            idea2.id = String(created.id);
            keepVersion(idea2, created);
            // The idea had reached the server before the tab went away: the trip just read has it too. Keep one.
            const twin = this.trip.bank.find((x) => x !== idea2 && x.id === idea2.id);
            if (twin) this.trip.bank.splice(this.trip.bank.indexOf(twin), 1);
            this.confirmed(idea2, 'b');
            this.emit('structure');
          },
          onDrop: () => {
            const k = this.trip.bank.indexOf(idea2);
            if (k >= 0) { this.trip.bank.splice(k, 1); this.emit('structure'); }
          },
        };
      }
      case 'bank.patch': {
        const idea = this.findIdea(i.ref);
        if (!idea) return 'gone';
        Object.assign(idea, i.fields);
        const moved = i.destRef !== undefined;
        if (moved) idea._dest = i.destRef ? this.findRef(i.destRef)?.dest._key ?? null : null;
        base(row, i.version, (v) => { idea.version = v; });
        return {
          run: async () => {
            if (!this.trip.bank.includes(idea)) throw new SkipOp('deleted');
            const body = moved ? { ...i.fields, destination_id: this.cityId(idea) } : i.fields;
            const saved = await api.updateBankPlace(this.tripId(), this.liveId(idea.id), body as Parameters<EditorApi['updateBankPlace']>[2], idea.version);
            keepVersion(idea, saved);
            this.track(this.refOf(idea, 'b'), idea.version);
          },
        };
      }
      case 'bank.delete': {
        const idea = this.findIdea(i.ref);
        if (!idea) return null; // already gone: nothing to delete
        this.trip.bank.splice(this.trip.bank.indexOf(idea), 1);
        base(row, i.version, (v) => { idea.version = v; });
        return { run: async () => { await api.deleteBankPlace(this.tripId(), this.liveId(idea.id), ...versionArg(idea)); } };
      }
      case 'act.toBank': {
        const loc = this.findRef(i.ref);
        const act = loc?.act;
        // The call had reached the server before the tab went away: the trip just read has the idea and not the place.
        if (!act || !loc?.day) return null;
        let idea = this.byNewRef.get(i.ideaRef) as EBankPlace | undefined;
        if (!idea) {
          idea = {
            _key: newKey('b'), id: newTempId(), name: act.name, lat: (act.lat as EBankPlace['lat']) ?? null, lng: (act.lng as EBankPlace['lng']) ?? null,
            notes: act.notes ?? null, maps_url: act.maps_url ?? null, _dest: loc.dest._key,
          };
          this.trip.bank.push(idea);
          this.adopt(idea, i.ideaRef);
        }
        const idea2 = idea;
        loc.day.activities.splice(loc.day.activities.indexOf(act), 1);
        base(row, i.version, (v) => { act.version = v; });
        const at = { dest: loc.dest, day: loc.day };
        return {
          run: async () => {
            const saved = await api.unscheduleActivity(this.tripId(), this.liveId(at.dest.id), this.liveId(at.day.id), this.liveId(act.id), {
              version: act.version, idempotencyKey: i.idem,
            });
            idea2.id = String(saved.id);
            keepVersion(idea2, saved);
            const twin = this.trip.bank.find((x) => x !== idea2 && x.id === idea2.id);
            if (twin) this.trip.bank.splice(this.trip.bank.indexOf(twin), 1);
            this.confirmed(idea2, 'b');
            this.emit('structure');
          },
          onDrop: () => {
            const k = this.trip.bank.indexOf(idea2);
            if (k >= 0) this.trip.bank.splice(k, 1);
            if (!this.locate(act._key)) at.day.activities.push(act);
            this.emit('structure');
          },
        };
      }
      case 'bank.schedule': {
        const loc = this.findRef(i.dayRef);
        const day = loc?.day;
        if (!loc || !day) return 'gone';
        const idea = this.findIdea(i.ref);
        // An idea no longer in the bank: the schedule may have reached the server before the tab went away (the trip just
        // read then has the place). It is sent again with its key: the server answers the first result, or refuses it.
        const id = idea?.id ?? (i.ref.startsWith('b#') ? i.ref.slice(2) : null);
        if (!id) return 'gone';
        let act: EActivity | undefined;
        if (idea) {
          this.trip.bank.splice(this.trip.bank.indexOf(idea), 1);
          base(row, i.version, (v) => { idea.version = v; });
          act = this.placeFromIdea(idea, day);
          day.activities.push(act);
          this.adopt(act, `n:${i.idem}`);
        }
        const shown = act;
        return {
          run: async () => {
            const at = this.locate(day._key);
            if (!at?.day) throw new SkipOp('deleted');
            const placed = await api.scheduleBankPlace(this.tripId(), this.liveId(idea?.id ?? id), Number(this.liveId(day.id)), {
              version: idea?.version ?? i.version, idempotencyKey: i.idem,
            });
            const twin = day.activities.find((x) => x !== shown && x.id === String(placed.id));
            if (shown && twin) day.activities.splice(day.activities.indexOf(twin), 1);
            if (shown) {
              shown.id = String(placed.id);
              keepVersion(shown, placed);
              this.confirmed(shown, 'a');
            }
            this.emit('structure');
          },
          onDrop: () => {
            if (shown) {
              const k = day.activities.indexOf(shown);
              if (k >= 0) day.activities.splice(k, 1);
            }
            if (idea && !this.trip.bank.includes(idea)) this.trip.bank.push(idea);
            this.emit('structure');
          },
        };
      }
    }
  }

  // ---- reload ---------------------------------------------------------------------------------

  /** Replace everything with the server's copy (after a refused change). */
  replaceTrip(trip: ApiTrip): void {
    for (const p of this.pending.values()) if (p.timer) clearTimeout(p.timer);
    this.pending.clear();
    this.trip = normalizeTrip(trip);
    this.adoptOrder();
    this.emit('structure');
    this.emit('trip');
  }
}

/**
 * A place added from a search keeps, as its maps_url, the Google Maps search the editor built for "name, city" at that
 * moment (views/cityView.ts addPlace). Renaming the place must move that link with the name, or "View on Maps" goes on
 * searching the old name. Only a link that is exactly the one built for the old name follows; a link the owner pasted
 * (any other value) is theirs and stays. A patch that sets maps_url itself is left alone.
 */
function followRename<F extends { name?: string; maps_url?: string | null }>(
  row: { name: string; maps_url: string | null; lat?: number | string | null; lng?: number | string | null },
  fields: F,
  city: { city_name?: string | null; country?: string | null } | undefined,
): F {
  if (fields.name === undefined || fields.name === row.name || fields.maps_url !== undefined || row.maps_url === null) return fields;
  const at = { city: city?.city_name, country: city?.country, lat: row.lat ?? null, lng: row.lng ?? null };
  if (row.maps_url !== googleMapsPlaceUrl({ name: row.name, ...at })) return fields;
  return { ...fields, maps_url: googleMapsPlaceUrl({ name: fields.name, ...at }) };
}
