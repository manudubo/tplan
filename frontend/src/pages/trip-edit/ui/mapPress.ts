/**
 * "Add here" on the editor's map (docs/design/MAP-CANVAS.md): the gestures that open the add sheet on an EMPTY point of the map.
 *
 * - Touch or pen: a press held LONG_PRESS_MS without moving more than MOVE_TOLERANCE_PX. A second finger (a pinch), a move
 *   (a pan or the page's scroll) or lifting the finger earlier cancels it. The click the browser sends after the long press is
 *   swallowed, so it reaches neither Leaflet nor the pin mode.
 * - Mouse: the right button (the browser's `contextmenu`, its own menu is not shown over the map).
 * - Keyboard: the context-menu key or Shift+F10 while the map itself has the focus: the point is the centre of the map.
 *   The list has the same action without the map ("Add a place" and "Drop a pin"): WCAG 2.5.7 and 2.1.1.
 * - Android sends its own `contextmenu` after a long touch: it is the same press, answered once.
 *
 * Presses on a marker, a popup, a Leaflet control or anything that is a control of its own (the day chips over the map, the pin
 * banner) are left alone: those keep their own meaning. Pure DOM, no Leaflet: the caller turns the client point into a place.
 */

export const LONG_PRESS_MS = 500;
export const MOVE_TOLERANCE_PX = 10;
/** How long after a handled press the browser's echo of it (a click, a contextmenu) is swallowed. */
const ECHO_MS = 800;
const OWN_TARGETS = '.leaflet-marker-icon, .leaflet-popup, .leaflet-control, .te-map-days, .te-pick-banner, a, button, input, select, textarea, [role="button"]';

export interface PressPoint {
  /** Client coordinates of the press (the map's centre for the keyboard). */
  x: number;
  y: number;
  via: 'touch' | 'mouse' | 'keyboard';
}

export interface MapPressOptions {
  /** Whether a press may open anything now (false in pin mode, for a Viewer, on the route). */
  enabled(): boolean;
  onPress(point: PressPoint): void;
  /** Hold time for touch (tests). */
  holdMs?: number;
}

function ownTarget(target: EventTarget | null, container: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const own = target.closest(OWN_TARGETS);
  return own !== null && own !== container && container.contains(own);
}

/** Install the gestures on `container` (the Leaflet container). Returns the function that removes every listener and timer. */
export function installMapPress(container: HTMLElement, opts: MapPressOptions): () => void {
  const hold = opts.holdMs ?? LONG_PRESS_MS;
  let track: { id: number; x: number; y: number; timer: ReturnType<typeof setTimeout> } | null = null;
  let echoUntil = 0;
  const touches = new Set<number>();

  const cancel = (): void => {
    if (track) clearTimeout(track.timer);
    track = null;
  };
  const fire = (point: PressPoint): void => {
    cancel();
    echoUntil = Date.now() + ECHO_MS;
    opts.onPress(point);
  };
  const centre = (via: PressPoint['via']): PressPoint => {
    const r = container.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, via };
  };

  const onDown = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse') return;
    touches.add(e.pointerId);
    if (touches.size > 1) { cancel(); return; } // a second finger: a pinch, never "add here"
    if (!e.isPrimary || ownTarget(e.target, container) || !opts.enabled()) return;
    const { pointerId: id, clientX: x, clientY: y } = e;
    track = { id, x, y, timer: setTimeout(() => fire({ x, y, via: 'touch' }), hold) };
  };
  const onMove = (e: PointerEvent): void => {
    if (!track || e.pointerId !== track.id) return;
    if (Math.hypot(e.clientX - track.x, e.clientY - track.y) > MOVE_TOLERANCE_PX) cancel();
  };
  const onEnd = (e: PointerEvent): void => {
    touches.delete(e.pointerId);
    if (track && e.pointerId === track.id) cancel();
  };
  const onClick = (e: MouseEvent): void => {
    if (Date.now() < echoUntil) { e.stopPropagation(); e.preventDefault(); }
  };
  const onContext = (e: MouseEvent): void => {
    if (ownTarget(e.target, container)) return;
    if (Date.now() < echoUntil) { e.preventDefault(); return; } // the echo of a press already answered
    if (!opts.enabled()) return;
    e.preventDefault();
    if (track) { const { x, y } = track; fire({ x, y, via: 'touch' }); return; } // Android's own long-press menu
    fire(e.button === 2 ? { x: e.clientX, y: e.clientY, via: 'mouse' } : centre('keyboard'));
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.target !== container) return; // a focused marker or control keeps its keys
    if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
    if (!opts.enabled()) return;
    e.preventDefault();
    fire(centre('keyboard'));
  };

  const ac = new AbortController();
  const on = { signal: ac.signal, capture: true } as const;
  container.addEventListener('pointerdown', onDown, on);
  container.addEventListener('pointermove', onMove, on);
  container.addEventListener('pointerup', onEnd, on);
  container.addEventListener('pointercancel', onEnd, on);
  container.addEventListener('click', onClick, on);
  container.addEventListener('contextmenu', onContext, on);
  container.addEventListener('keydown', onKey, on);
  return () => { cancel(); ac.abort(); };
}
