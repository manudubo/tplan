/**
 * Reorder a list by pointer drag (mouse, touch, pen) or keyboard.
 *
 * Pointer: press the handle, move; the row under the pointer shows a drop
 * line; release to commit. Keyboard: with the handle focused, ArrowUp /
 * ArrowDown move the row one place (Home / End to the ends) — the same call
 * the visible up/down buttons make. Nothing here knows about data: it reports
 * `onMove(fromIndex, toIndex)` and the owner re-renders.
 *
 * `enhance` (WP-14, behind VITE_FEATURE_REORDER_MODE) adds, and nothing else changes without it:
 *   - edge scrolling: held near the top or bottom of the screen, the page scrolls under a still finger and the drop line
 *     follows, so a place can be dragged across a long day in one gesture
 *   - Escape cancels a drag in progress (a pointercancel already did)
 *   - keyboard pick-up: Space or Enter on the handle picks the row up (spoken), the arrows move it, Space or Enter drops it,
 *     Escape puts it back where it was; the arrows alone still move a row, as before
 */

/**
 * Index the dragged row should land on, given the vertical midpoints of the
 * rows (in order, including the dragged one) and the pointer's Y.
 * Pure: unit-tested.
 */
export function dropIndex(midpoints: number[], pointerY: number, fromIndex: number): number {
  let to = 0;
  for (let i = 0; i < midpoints.length; i++) {
    if (i === fromIndex) continue;
    if (midpoints[i]! < pointerY) to += 1;
  }
  return to;
}

export interface SortableEnhance {
  /** The owner words what the keyboard did, for a live region: picked up, dropped, or put back (index is 0-based). */
  say: (state: 'pick' | 'drop' | 'cancel', row: HTMLElement, index: number, total: number) => void;
  /** Wraps the commit of a drag released over the list (not a key press), so the owner can tell the two apart. */
  drop?: (commit: () => void) => void;
}

/** Pixels from the top or bottom of the screen where a drag starts to scroll the page, and the fastest step per frame. */
const EDGE = 72;
const MAX_STEP = 18;

/** How far to scroll this frame for a pointer at `y` in a viewport of `vh`, with `bottom` px at the bottom covered by a bar. Pure. */
export function edgeScrollStep(y: number, vh: number, bottom = 0): number {
  const lower = vh - bottom;
  if (y < EDGE) return -Math.ceil((MAX_STEP * (EDGE - Math.max(y, 0))) / EDGE);
  if (y > lower - EDGE) return Math.ceil((MAX_STEP * (Math.min(y, lower) - (lower - EDGE))) / EDGE);
  return 0;
}

export interface SortableOptions {
  /** Selector (relative to a row) of the drag handle. */
  handle: string;
  onMove: (fromIndex: number, toIndex: number) => void;
  /** Selector (document-wide) of elements a row can be dropped on. */
  dropTarget?: string;
  onDropOn?: (fromIndex: number, target: HTMLElement) => void;
  /** WP-14: edge scrolling, Escape to cancel, keyboard pick-up. Left out, the behaviour is exactly the earlier one. */
  enhance?: SortableEnhance;
  /** Wraps the commit of a drag released over the list, never a key press (motion v2 animates it); `enhance.drop` wins. */
  onDrop?: (commit: () => void) => void;
}

const ROW_SELECTOR = ':scope > [data-key]';

function rows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(ROW_SELECTOR));
}

export function makeSortable(container: HTMLElement, opts: SortableOptions): () => void {
  let drag: { row: HTMLElement; from: number; to: number; pointerId: number; over: HTMLElement | null } | null = null;
  let last = { x: 0, y: 0 };
  let frame = 0;
  let grabbed: { key: string; from: number } | null = null;

  const setOver = (el: HTMLElement | null): void => {
    if (!drag || drag.over === el) return;
    drag.over?.classList.remove('is-drop-target');
    drag.over = el;
    el?.classList.add('is-drop-target');
  };

  const targetAt = (x: number, y: number): HTMLElement | null => {
    if (!opts.dropTarget) return null;
    const hit = document.elementFromPoint?.(x, y);
    return (hit as HTMLElement | null)?.closest<HTMLElement>(opts.dropTarget) ?? null;
  };

  const clearMarks = (): void => {
    for (const r of rows(container)) r.classList.remove('is-drop-before', 'is-drop-after', 'is-dragging');
  };

  const mark = (): void => {
    if (!drag) return;
    const list = rows(container);
    for (const r of list) r.classList.remove('is-drop-before', 'is-drop-after');
    const others = list.filter((r) => r !== drag!.row);
    if (others.length === 0) return;
    if (drag.to >= others.length) others[others.length - 1]!.classList.add('is-drop-after');
    else others[drag.to]!.classList.add('is-drop-before');
  };

  const onPointerDown = (e: PointerEvent): void => {
    const target = e.target as HTMLElement | null;
    const handle = target?.closest<HTMLElement>(opts.handle);
    if (!handle || !container.contains(handle) || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const row = handle.closest<HTMLElement>('[data-key]');
    if (!row || row.parentElement !== container) return;
    const from = rows(container).indexOf(row);
    drag = { row, from, to: from, pointerId: e.pointerId, over: null };
    row.classList.add('is-dragging');
    handle.setPointerCapture?.(e.pointerId);
    last = { x: e.clientX, y: e.clientY };
    e.preventDefault();
  };

  const place = (x: number, y: number): void => {
    if (!drag) return;
    const mids = rows(container).map((r) => {
      const b = r.getBoundingClientRect();
      return b.top + b.height / 2;
    });
    setOver(targetAt(x, y));
    drag.to = drag.over ? drag.from : dropIndex(mids, y, drag.from);
    mark();
  };

  const bottomBar = (): number => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--jp-bottomnav-h')) || 0;
  // One step per frame while the pointer is in an edge zone; the page moves under a still finger, so the drop line is
  // worked out again from where the pointer was last seen (no pointermove arrives while it rests).
  const scrollTick = (): void => {
    frame = 0;
    if (!drag) return;
    const step = edgeScrollStep(last.y, window.innerHeight, bottomBar());
    if (step === 0) return;
    window.scrollBy(0, step);
    place(last.x, last.y);
    frame = requestAnimationFrame(scrollTick);
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    place(e.clientX, e.clientY);
    if (opts.enhance) {
      last = { x: e.clientX, y: e.clientY };
      if (!frame && edgeScrollStep(last.y, window.innerHeight, bottomBar()) !== 0) frame = requestAnimationFrame(scrollTick);
    }
  };

  const onEscape = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !drag) return;
    drag.over?.classList.remove('is-drop-target');
    drag = null;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    clearMarks();
    e.stopPropagation();
  };

  const finish = (e: PointerEvent, commit: boolean): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const { from, to, over } = drag;
    over?.classList.remove('is-drop-target');
    drag = null;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    clearMarks();
    if (!commit) return;
    if (over && opts.onDropOn) opts.onDropOn(from, over);
    else if (from !== to) {
      const wrap = opts.enhance?.drop ?? opts.onDrop;
      if (wrap) wrap(() => opts.onMove(from, to));
      else opts.onMove(from, to);
    }
  };

  const onPointerUp = (e: PointerEvent): void => finish(e, true);
  const onPointerCancel = (e: PointerEvent): void => finish(e, false);

  const onKeyDown = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null;
    const handle = target?.closest<HTMLElement>(opts.handle);
    if (!handle || !container.contains(handle)) return;
    const row = handle.closest<HTMLElement>('[data-key]');
    if (!row || row.parentElement !== container) return;
    const list = rows(container);
    const i = list.indexOf(row);
    const key = row.dataset['key']!;
    const say = opts.enhance?.say;
    if (say && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      if (e.repeat) return;
      if (grabbed?.key === key) { grabbed = null; say('drop', row, i, list.length); } else { grabbed = { key, from: i }; say('pick', row, i, list.length); }
      return;
    }
    if (say && e.key === 'Escape' && grabbed?.key === key) {
      e.preventDefault();
      e.stopPropagation();
      const back = grabbed.from;
      grabbed = null;
      if (back !== i) opts.onMove(i, back);
      say('cancel', row, back, list.length);
      return;
    }
    let to = i;
    if (e.key === 'ArrowUp') to = i - 1;
    else if (e.key === 'ArrowDown') to = i + 1;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = list.length - 1;
    else return;
    e.preventDefault();
    if (to < 0 || to >= list.length || to === i) return;
    opts.onMove(i, to);
  };
  // Focus moved to the handle of another place: the pick-up is over (a row that was moved and refocused keeps its key).
  const onFocusIn = (e: FocusEvent): void => {
    if (!grabbed) return;
    const key = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-key]')?.dataset['key'];
    if (key !== grabbed.key) grabbed = null;
  };

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', onPointerUp);
  container.addEventListener('pointercancel', onPointerCancel);
  container.addEventListener('keydown', onKeyDown);
  if (opts.enhance) {
    document.addEventListener('keydown', onEscape, true);
    container.addEventListener('focusin', onFocusIn);
  }
  return () => {
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('pointermove', onPointerMove);
    container.removeEventListener('pointerup', onPointerUp);
    container.removeEventListener('pointercancel', onPointerCancel);
    container.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('keydown', onEscape, true);
    container.removeEventListener('focusin', onFocusIn);
    if (frame) cancelAnimationFrame(frame);
  };
}
