/**
 * Motion helpers (docs/design/MOTION-SYSTEM.md). Progressive enhancement: everything here is a no-op when
 * the browser lacks the feature or the person asked for reduced motion (prefers-reduced-motion), and the
 * page works exactly the same without it. Only transform and opacity are ever animated, with the --jp-dur-*
 * tokens of core.css.
 */
import { isMotionV2Enabled } from './motionFlag';

// styles/motion-v2.css only styles html[data-motion-vt], which runMotionTransition sets with the flag on, so it is inert
// with the flag off: then it is never fetched (about 0.45 KB gzip less up front on every page that loads this module).
// With the flag on it is fetched with this module. No transition starts before it is in the page: it holds the rule that
// lets a tap reach the page during a transition (pointer-events: none on the snapshot). Without it the first transition,
// on a page that fetches this module only when a sheet closes (the dashboard), swallowed the next click (second audit
// round, e2e-prodflags: dashboard-trips "clicking anywhere on the card opens it").
let stylesReady = false;
let stylesAsked = false;
function loadStyles(): void {
  if (stylesAsked) return;
  stylesAsked = true;
  void import('@/styles/motion-v2.css').then(() => { stylesReady = true; }, () => { stylesAsked = false; });
}
if (isMotionV2Enabled()) loadStyles();

/** Test-only: the stylesheet as loaded (true) or not yet (false). */
export function __setMotionStylesReadyForTests(ready: boolean): void {
  stylesReady = ready;
  stylesAsked = ready;
}

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Give a freshly inserted element the class `is-entering` (a short fade, see trip-edit.css) and drop it when
 * that animation ends, so moving the node later does not replay it. No-op with reduced motion.
 */
export function markEntering(el: HTMLElement): void {
  if (prefersReducedMotion()) return;
  el.classList.add('is-entering');
  el.addEventListener('animationend', (e) => { if (e.target === el) el.classList.remove('is-entering'); });
}

interface ViewTransitionLike {
  finished: Promise<void>;
  ready: Promise<void>;
  updateCallbackDone: Promise<void>;
}
interface ViewTransitionDocument {
  startViewTransition?: (update: () => void) => ViewTransitionLike;
}

/** Transitions in flight: the class stays on <html> until the last one ends. */
let active = 0;

/**
 * Run `update` inside a View Transition when the browser has them; otherwise (or with reduced motion)
 * run it at once. `update` may therefore run on the next frame: do not read its result on the next line.
 * While a transition lasts <html> carries the class `ai-vt`, which scopes the CSS to this dialog.
 * A transition skipped because a newer one started rejects its promises: they are all handled here, so
 * nothing reaches the page as an unhandled rejection.
 */
export function withStageTransition(update: () => void): void {
  const doc = document as unknown as ViewTransitionDocument;
  if (typeof doc.startViewTransition !== 'function' || prefersReducedMotion() || document.visibilityState === 'hidden') {
    update();
    return;
  }
  const root = document.documentElement;
  let ran = false;
  const once = (): void => {
    if (ran) return;
    ran = true;
    update();
  };
  try {
    const t = doc.startViewTransition(once);
    active += 1;
    root.classList.add('ai-vt');
    const done = (): void => {
      active = Math.max(0, active - 1);
      if (active === 0) root.classList.remove('ai-vt');
    };
    t.finished.then(done, done);
    t.ready.catch(() => undefined);
    t.updateCallbackDone.catch(() => undefined);
  } catch {
    // startViewTransition threw: the callback may or may not have run, never run it twice.
    once();
  }
}

/**
 * Plain in-page View Transition for callers that need no scoping class (tripDetail's stop switch). Same
 * contract as `withStageTransition`: `update` runs exactly once, now or on the next frame, and every promise
 * the browser hands back is handled. A transition that is skipped or aborted (a newer one started, the tab went
 * hidden, the document was replaced) rejects `ready`, `finished` and `updateCallbackDone` with an
 * AbortError/InvalidStateError; left unhandled they surface in the console as "Uncaught (in promise)".
 */
export function runViewTransition(update: () => void): void {
  const doc = document as unknown as ViewTransitionDocument;
  if (typeof doc.startViewTransition !== 'function' || prefersReducedMotion() || document.visibilityState === 'hidden') {
    update();
    return;
  }
  let ran = false;
  const once = (): void => {
    if (ran) return;
    ran = true;
    update();
  };
  try {
    const t = doc.startViewTransition(once);
    const swallow = (): void => undefined;
    t.ready.catch(swallow);
    t.finished.catch(swallow);
    t.updateCallbackDone.catch(swallow);
  } catch {
    once();
  }
}

/** True when this browser can run a same-document View Transition (`document.startViewTransition`). */
export function supportsViewTransitions(): boolean {
  return typeof document !== 'undefined' && typeof (document as unknown as ViewTransitionDocument).startViewTransition === 'function';
}

/** What changes, so styles/motion-v2.css knows which part moves: a day tab, a moved stop, a closing sheet. */
export type MotionKind = 'day' | 'reorder' | 'sheet';

export interface MotionOptions {
  /** A day switch: the new day comes from the end of the row (forward) or from its start (back). */
  direction?: 'forward' | 'back';
  /** Elements that are still the same nodes after `update` and should travel to their new place (one name each). */
  named?: () => readonly HTMLElement[];
  /** The build switch; tests pass it. Defaults to VITE_FEATURE_MOTION_V2 (off). */
  enabled?: boolean;
}

/** More named elements than this and none is named: the transition is then a plain fade, cheap on a long list. */
const MAX_NAMED = 60;
/** The newest motion transition: only its end clears the attribute (a newer one skips the older, whose end comes first). */
let latestMotion = 0;

/**
 * Motion v2 (VITE_FEATURE_MOTION_V2, off by default): run `update` inside a short same-document View Transition.
 *  - Flag off, no API, reduced motion or a hidden tab: `update` runs at once, exactly as without this helper.
 *  - Otherwise `update` runs once, a frame later, and <html> carries `data-motion-vt="<kind>"` (and `data-motion-dir`)
 *    until the transition ends, which is what scopes styles/motion-v2.css. A skipped or aborted transition rejects its
 *    three promises: all are handled, so nothing reaches the console.
 *  - Focus and announcements stay with the caller's `update`; if the update moved the focused node and the focus fell
 *    to <body>, it goes back to that node.
 * Returns true when a transition was started (the update is then deferred).
 */
export function runMotionTransition(kind: MotionKind, update: () => void, opts: MotionOptions = {}): boolean {
  const enabled = opts.enabled ?? isMotionV2Enabled();
  if (!enabled || !supportsViewTransitions() || prefersReducedMotion() || document.visibilityState === 'hidden') {
    update();
    return false;
  }
  if (!stylesReady) {
    // The stylesheet is still on its way: this change happens at once, the next one moves.
    loadStyles();
    update();
    return false;
  }
  const doc = document as unknown as Required<ViewTransitionDocument>;
  const root = document.documentElement;
  const had = document.activeElement as HTMLElement | null;
  let ran = false;
  const once = (): void => {
    if (ran) return;
    ran = true;
    update();
    if (had && had !== document.body && had.isConnected && document.activeElement === document.body) had.focus({ preventScroll: true });
  };
  const named = opts.named?.() ?? [];
  const tagged = named.length <= MAX_NAMED ? named.map((el, i) => {
    const name = `jp-mvt-${i}`;
    el.style.setProperty('view-transition-name', name); // a CSSOM property: the CSP's style rule is not involved
    return [el, name] as const;
  }) : [];
  const untag = (): void => {
    for (const [el, name] of tagged) if (el.style.getPropertyValue('view-transition-name') === name) el.style.removeProperty('view-transition-name');
  };
  root.dataset['motionVt'] = kind;
  if (opts.direction) root.dataset['motionDir'] = opts.direction;
  else delete root.dataset['motionDir'];
  const id = ++latestMotion;
  const end = (): void => {
    untag();
    if (id === latestMotion) {
      delete root.dataset['motionVt'];
      delete root.dataset['motionDir'];
    }
  };
  try {
    const t = doc.startViewTransition(once);
    t.finished.then(end, end);
    t.ready.catch(() => undefined);
    t.updateCallbackDone.catch(() => undefined);
  } catch {
    end();
    once(); // startViewTransition threw: the callback may or may not have run, never run it twice
    return false;
  }
  return true;
}

/** Which way a day switch goes in `order` (the tabs' order): forward to a later tab, back to an earlier one; none when unknown. */
export function motionDirection(order: readonly string[], from: string | null, to: string | null): 'forward' | 'back' | undefined {
  if (from === null || to === null) return undefined;
  const a = order.indexOf(from);
  const b = order.indexOf(to);
  if (a < 0 || b < 0 || a === b) return undefined;
  return b > a ? 'forward' : 'back';
}

/**
 * A day tab switch (city pages, the trip page, the editor). `person`: the event came from the person's own tap or key press
 * (`event.isTrusted`); a scripted `el.click()` (a deep link, the map's reset) must see the new list at once, because its caller
 * reads it on the next line. Motion v2 then slides the day in from the side its tab is on; otherwise `apply` runs now.
 */
export function dayTabTransition(person: boolean, apply: () => void, order: readonly string[], from: string | null, to: string | null): void {
  if (person) runMotionTransition('day', apply, { direction: motionDirection(order, from, to) });
  else apply();
}
