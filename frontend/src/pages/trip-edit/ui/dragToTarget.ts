/**
 * Drag an item onto a drop target elsewhere on the page (mouse, touch, pen): the place bank's ideas onto a day
 * (docs/design/PLACE-BANK.md, round 5). The same gesture as `sortable.ts` (pointer capture, `elementFromPoint`, the
 * `is-drop-target` mark, edge scrolling, Escape and pointercancel put it back), but the item does not move in its list:
 * a ghost with its name follows the pointer, and only a release over a target commits.
 *
 * Dragging is never the only way (WCAG 2.2, 2.5.7): the owner keeps a button that does the same without a drag.
 * A press that does not travel `SLOP` pixels is a plain click on the handle; a real drag swallows the click that follows.
 */
import { edgeScrollStep } from './sortable';

/** Pixels a press must travel before it is a drag (a shaky tap stays a click). */
export const SLOP = 6;

export interface DragToTargetOptions {
  /** Selector (relative to the container) of the handle that starts a drag. */
  handle: string;
  /** Selector of the item a handle belongs to (its `closest`). */
  item: string;
  /** Selector (document-wide) of what an item can be dropped on. */
  dropTarget: string;
  /** The words the ghost shows for an item (its name). */
  label: (item: HTMLElement) => string;
  /** A release over `target`: the owner commits. */
  onDrop: (item: HTMLElement, target: HTMLElement) => void;
}

interface Drag {
  item: HTMLElement;
  pointerId: number;
  x0: number;
  y0: number;
  moved: boolean;
  over: HTMLElement | null;
  ghost: HTMLElement | null;
}

export function makeDragToTarget(container: HTMLElement, opts: DragToTargetOptions): () => void {
  let drag: Drag | null = null;
  let last = { x: 0, y: 0 };
  let frame = 0;
  let swallowClick = false;

  const setOver = (el: HTMLElement | null): void => {
    if (!drag || drag.over === el) return;
    drag.over?.classList.remove('is-drop-target');
    drag.over = el;
    el?.classList.add('is-drop-target');
  };

  // The ghost has pointer-events: none (CSS), so the hit test sees what is under it.
  const targetAt = (x: number, y: number): HTMLElement | null => {
    const hit = document.elementFromPoint?.(x, y) as HTMLElement | null;
    return hit?.closest<HTMLElement>(opts.dropTarget) ?? null;
  };

  const follow = (x: number, y: number): void => {
    if (!drag?.ghost) return;
    drag.ghost.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };

  const place = (x: number, y: number): void => {
    if (!drag?.moved) return;
    follow(x, y);
    setOver(targetAt(x, y));
  };

  const end = (): void => {
    if (!drag) return;
    drag.over?.classList.remove('is-drop-target');
    drag.item.classList.remove('is-dragging');
    drag.ghost?.remove();
    drag = null;
    document.documentElement.classList.remove('is-dragging-idea');
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
  };

  const bottomBar = (): number => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--jp-bottomnav-h')) || 0;
  const scrollTick = (): void => {
    frame = 0;
    if (!drag?.moved) return;
    const step = edgeScrollStep(last.y, window.innerHeight, bottomBar());
    if (step === 0) return;
    window.scrollBy(0, step);
    place(last.x, last.y);
    frame = requestAnimationFrame(scrollTick);
  };

  const onPointerDown = (e: PointerEvent): void => {
    const handle = (e.target as HTMLElement | null)?.closest<HTMLElement>(opts.handle);
    if (!handle || !container.contains(handle) || handle.hidden || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const item = handle.closest<HTMLElement>(opts.item);
    if (!item) return;
    end();
    drag = { item, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, moved: false, over: null, ghost: null };
    handle.setPointerCapture?.(e.pointerId);
    last = { x: e.clientX, y: e.clientY };
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    last = { x: e.clientX, y: e.clientY };
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < SLOP) return;
      drag.moved = true;
      drag.item.classList.add('is-dragging');
      document.documentElement.classList.add('is-dragging-idea');
      const ghost = document.createElement('div');
      ghost.className = 'te-drag-ghost';
      ghost.setAttribute('aria-hidden', 'true');
      ghost.textContent = opts.label(drag.item);
      document.body.append(ghost);
      drag.ghost = ghost;
    }
    e.preventDefault();
    place(e.clientX, e.clientY);
    if (!frame && edgeScrollStep(last.y, window.innerHeight, bottomBar()) !== 0) frame = requestAnimationFrame(scrollTick);
  };

  const finish = (e: PointerEvent, commit: boolean): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const { item, over, moved } = drag;
    end();
    if (!moved) return; // a tap: the click that follows is the handle's own
    swallowClick = true;
    setTimeout(() => { swallowClick = false; }, 0);
    if (commit && over) opts.onDrop(item, over);
  };

  const onPointerUp = (e: PointerEvent): void => finish(e, true);
  const onPointerCancel = (e: PointerEvent): void => finish(e, false);
  const onClick = (e: MouseEvent): void => {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopPropagation();
  };
  const onEscape = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !drag?.moved) return;
    end();
    e.stopPropagation();
  };

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', onPointerUp);
  container.addEventListener('pointercancel', onPointerCancel);
  container.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onEscape, true);
  return () => {
    end();
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('pointermove', onPointerMove);
    container.removeEventListener('pointerup', onPointerUp);
    container.removeEventListener('pointercancel', onPointerCancel);
    container.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onEscape, true);
  };
}
