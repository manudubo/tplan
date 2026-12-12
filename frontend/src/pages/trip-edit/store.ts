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

import { t as tr } from '@/i18n';
import type * as Client from '@/api/client';
import type { ApiTrip } from '@/types';
import { newIdempotencyKey } from '@/api/idempotencyKey';
import { SaveQueue, SkipOp, type QueueOp } from './saveQueue';
import { batch, signal, type Signal } from './signals';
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
  verb?: 'moved' | 'sorted';
}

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
const ROW_LOCAL: ReadonlySet<string> = new Set(['name', 'time', 'notes', 'maps_url']);

type ActivityFields = Partial<Pick<EActivity, 'name' | 'time' | 'notes' | 'maps_url' | 'is_optional' | 'is_generic' | 'lat' | 'lng'>>;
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
  /**
   * The queued calls of each place added in this session (its create first, then edits and moves made before they were sent),
   * so an Undo of the add can take them all back (undoAdd). Only places added here are tracked.
   */
  private ownOps = new WeakMap<EActivity, QueueOp[]>();
  /** Same for a day row created on the way (ensureDay): an undone add must not leave an empty day waiting to be created. */
  private dayOps = new WeakMap<EDay, QueueOp>();
  /** order_index the server holds per destination (_key), to save only what a renumbering changed. */
  private persistedOrder = new Map<string, number>();
  /**
   * Activities with a move to another day not yet confirmed by the server, and where the server
   * still has them. Saves that run before the move lands (field edits, a day reorder) must address
   * the server's day, not the one the user already dropped the place on.
   */
  private home = new Map<string, { act: EActivity; dest: EDest; day: EDay; pending: number }>();
  private lastDelete: { label: string; verb?: 'moved' | 'sorted'; undo: () => void; commit: () => void; ms: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
  /** The undo timer is paused while the user is on the undo bar (focus, hover or touch). */
  private undoHeld = false;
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
    this.queue.enqueue(op);
  }

  /** Queue a call that belongs to one place; for a place added in this session it is remembered so undoAdd can take it back. */
  private opOf(act: EActivity, op: QueueOp): void {
    this.ownOps.get(act)?.push(op);
    this.queue.enqueue(op);
  }

  // ---- trip -------------------------------------------------------------------

  patchTrip(fields: TripFields, immediate = false): void {
    Object.assign(this.trip, fields);
    this.schedule('trip', Object.keys(fields), (keys) => {
      this.op({
        label: tr('editor.op.saveTrip'),
        run: async () => {
          // SV-04: say which version of the trip this edit is based on (a save from another tab is then 409, shown like any stale save).
          const res = await this.api.updateTrip(this.tripId(), pick(this.trip, keys) as Parameters<EditorApi['updateTrip']>[1], ...versionArg(this.trip));
          keepVersion(this.trip, res);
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
        this.op({
          label: tr('editor.op.reorder', { name: d.city_name }),
          run: async () => {
            const live = this.dest(d._key);
            if (!live) throw new SkipOp('deleted');
            const sent = live.order_index;
            const saved = await this.api.updateDestination(this.tripId(), this.liveId(live.id), pick(live, keys) as Parameters<EditorApi['updateDestination']>[2], ...versionArg(live));
            keepVersion(live, saved);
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
    let destBody: Parameters<EditorApi['createDestination']>[1] | undefined;
    this.op({
      label: tr('editor.op.add', { name: dest.city_name }),
      run: async () => {
        // FP-03: the body is taken once and every retry sends it with the same key (a changed body is another request).
        destBody ??= {
          city_name: dest.city_name,
          country: dest.country,
          start_date: dest.start_date,
          end_date: dest.end_date,
          lat: dest.lat,
          lng: dest.lng,
          zoom_level: dest.zoom_level,
          order_index: dest.order_index,
        };
        const created = await this.api.createDestination(this.tripId(), destBody, { idempotencyKey: destKey });
        dest.id = String(created.id);
        keepVersion(dest, created);
        this.persistedOrder.set(dest._key, dest.order_index);
        this.emit('structure');
      },
      onDrop: () => this.dropDestination(dest._key),
    });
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
      this.op({
        label: tr('editor.op.save', { name: dest.city_name }),
        run: async () => {
          if (!this.dest(key)) throw new SkipOp('deleted');
          const saved = await this.api.updateDestination(this.tripId(), this.liveId(dest.id), pick(dest, keys) as Parameters<EditorApi['updateDestination']>[2], ...versionArg(dest));
          keepVersion(dest, saved);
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
      this.op({
        label: tr('editor.op.delete', { name: dest.city_name }),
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
      this.op({
        label: tr('editor.op.saveHotel', { name: dest.city_name }),
        run: async () => {
          if (!this.dest(destKey) || dest.hotel !== hotel) throw new SkipOp('gone');
          const saved = await this.api.upsertHotel(this.tripId(), this.liveId(dest.id), {
            name: hotel.name,
            lat: hotel.lat,
            lng: hotel.lng,
            url: hotel.url ?? null,
            check_in_date: hotel.check_in_date,
            check_out_date: hotel.check_out_date,
          }, ...versionArg(hotel));
          if (isTempId(hotel.id)) hotel.id = String(saved.id);
          keepVersion(hotel, saved);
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
      this.op({
        label: tr('editor.op.removeHotel', { name: dest.city_name }),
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
    let dayBody: Parameters<EditorApi['createDay']>[2] | undefined;
    const dayOp: QueueOp = {
      label: tr('editor.op.addDay', { date }),
      run: async () => {
        dayBody ??= { date: day.date, label: day.label, color_hex: day.color_hex, order_index: day.order_index };
        const created = await this.api.createDay(this.tripId(), this.liveId(dest.id), dayBody, { idempotencyKey: dayKey });
        day.id = String(created.id);
        keepVersion(day, created);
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
      this.op({
        label: tr('editor.op.save', { name: day.date }),
        run: async () => {
          if (!this.locate(dayKey)) throw new SkipOp('deleted');
          const saved = await this.api.updateDay(this.tripId(), this.liveId(dest.id), this.liveId(day.id), pick(day, keys) as Parameters<EditorApi['updateDay']>[3], ...versionArg(day));
          keepVersion(day, saved);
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
      is_optional: data.is_optional ?? false,
      is_generic: data.is_generic ?? false,
      order_index: nextOrderIndex(day.activities),
      // WP-16: on a trip somebody else works on, the new place says it is the person's own ("Added by you").
      ...(this.trip.shared_with_others || this.trip.role === 'editor' ? { added_by_you: true } : {}),
    };
    day.activities.push(act);
    this.emit('structure');
    const actKey = newIdempotencyKey();
    let actBody: Parameters<EditorApi['createActivity']>[3] | undefined;
    const createOp: QueueOp = {
      label: tr('editor.op.add', { name: act.name }),
      run: async () => {
        actBody ??= {
          name: act.name, lat: act.lat, lng: act.lng, notes: act.notes, time: act.time,
          maps_url: act.maps_url, is_optional: act.is_optional, is_generic: act.is_generic,
          order_index: act.order_index,
        };
        const created = await this.api.createActivity(this.tripId(), this.liveId(dest.id), this.liveId(day.id), actBody, {
          idempotencyKey: actKey,
        });
        act.id = String(created.id);
        keepVersion(act, created);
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
    this.op({
      label: tr('editor.op.delete', { name: act.name }),
      run: async () => { await this.api.deleteActivity(this.tripId(), this.liveId(dest.id), this.liveId(day.id), this.liveId(act.id), ...versionArg(act)); },
    });
    return true;
  }

  patchActivity(actKey: string, fields: ActivityFields, immediate = false): void {
    const loc = this.locate(actKey);
    if (!loc?.act || !loc.day) return;
    const { act } = loc;
    Object.assign(act, fields);
    const touched = Object.keys(fields);
    this.schedule(`act:${actKey}`, touched, (keys) => {
      this.opOf(act, {
        label: tr('editor.op.save', { name: act.name }),
        run: async () => {
          const at = this.home.get(actKey) ?? this.locate(actKey);
          if (!at?.day) throw new SkipOp('deleted');
          const { dest, day } = at;
          const saved = await this.api.updateActivity(this.tripId(), this.liveId(dest.id), this.liveId(day.id), this.liveId(act.id),
            pick(act, keys) as Parameters<EditorApi['updateActivity']>[4], ...versionArg(act));
          keepVersion(act, saved);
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
    if (this.reorderQueued.has(day._key)) return;
    this.reorderQueued.add(day._key);
    this.op({
      label: tr('editor.op.saveOrder'),
      run: async () => {
        this.reorderQueued.delete(day._key);
        if (!this.locate(day._key)) throw new SkipOp('deleted');
        const ids = this.serverMembers(day).map((a) => Number(this.liveId(a.id)));
        // SV-04: the order has its own version (`order_version`), so a label edit of the same day never makes a drag stale.
        const seen = day.order_version;
        await this.api.reorderActivities(this.tripId(), this.liveId(dest.id), this.liveId(day.id), ids, seen, (v) => { day.order_version = v; });
      },
    });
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
      this.opOf(act, {
        label: tr('editor.op.move', { name: act.name }),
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
      this.op({
        label: tr('editor.op.delete', { name: act.name }),
        run: async () => { await this.api.deleteActivity(this.tripId(), this.liveId(dest.id), this.liveId(day.id), this.liveId(act.id), ...versionArg(act)); },
      });
    });
  }

  // ---- deferred delete + undo ----------------------------------------------------------------

  deferDelete(label: string, undo: () => void, commit: () => void, verb?: 'moved' | 'sorted', ms: number = this.undoMs): void {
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
