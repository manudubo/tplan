/**
 * The view that owns the document right now (the trip page, the editor), so the in-document handoff can tear it down
 * without importing it: importing a page module runs its init (docs/design/FEWER-DOCUMENTS-SESSION-CHECKS.md).
 * Holds no state of the page itself, only the way to stop it.
 */
export interface AppView {
  readonly name: 'dashboard' | 'trip' | 'editor';
  /**
   * Stop everything the view started on the document (listeners, timers, maps, subscriptions, answers still in flight)
   * and leave its DOM for the caller to remove. Idempotent. The caller decides BEFORE whether leaving is allowed.
   */
  teardown(): void;
  /**
   * Optional: called BEFORE teardown when the document is about to be handed to another view. Sends what is waiting and
   * answers whether leaving loses nothing; false means "use the normal navigation", where the browser asks as it always did.
   */
  settle?(): Promise<boolean>;
}

let current: AppView | null = null;
const registered = new Set<(view: AppView) => void>();

export function registerView(view: AppView): void {
  current = view;
  for (const fn of [...registered]) fn(view);
}

/** Called each time a view registers (the router, to catch up on a Back that came while the page was starting). */
export function onViewRegistered(fn: (view: AppView) => void): () => void {
  registered.add(fn);
  return () => { registered.delete(fn); };
}

export function currentView(): AppView | null {
  return current;
}

export function clearView(view: AppView): void {
  if (current === view) current = null;
}

// ---------------------------------------------------------------------------
// Entry deferral: a page module starts itself when it is imported. The handoff imports the editor BEFORE it tears the
// trip page down (so a failed download leaves the trip page untouched), and starts it afterwards by hand.
// ---------------------------------------------------------------------------
let entryDeferred = false;

/** Called by the router right before it imports a page module: that module must not start itself. */
export function deferEntryStart(): void {
  entryDeferred = true;
}

/** True once the router asked for it; page modules check this where they would self-start. */
export function isEntryStartDeferred(): boolean {
  return entryDeferred;
}

// ---------------------------------------------------------------------------
// Programmatic hop: a page that navigates by itself (a trip was just created, so go and edit it) asks the router, if
// there is one, to do it in the same document.
// ---------------------------------------------------------------------------
type Hop = (url: string, options: { skipSettle: boolean }) => boolean;
let hop: Hop | null = null;

/** The router installs itself here; passing null removes it. */
export function setDocumentHop(fn: Hop | null): void {
  hop = fn;
}

/**
 * Go to `href` in this document when the router can do it; false means "nobody did, use the normal navigation".
 * `skipSettle` is for a caller that knows leaving loses nothing (its own work just finished), so the view's own
 * "is anything half done?" check is not asked.
 */
export function goInDocument(href: string, options: { skipSettle?: boolean } = {}): boolean {
  return hop ? hop(href, { skipSettle: options.skipSettle === true }) : false;
}
