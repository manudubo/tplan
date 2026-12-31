// Motion v2 (docs/design/MOTION-SYSTEM.md): runMotionTransition, the one door to the same-document View Transitions behind
// VITE_FEATURE_MOTION_V2. Off (the default) it must change nothing; on, it detects the API, falls back to an instant update,
// handles every promise, and keeps the focus where the update leaves it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setMotionStylesReadyForTests, dayTabTransition, motionDirection, runMotionTransition, supportsViewTransitions } from '@/modules/motion';
import { isMotionV2Enabled } from '@/modules/motionFlag';

type Doc = { startViewTransition?: unknown };
const ROOT = join(__dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

/** A View Transition stand-in: runs the update on the next microtask, and lets the test end or skip it. */
function stubVt(opts: { skip?: boolean } = {}) {
  const calls: Array<() => void> = [];
  const finish: Array<() => void> = [];
  (document as unknown as Doc).startViewTransition = vi.fn((cb: () => void) => {
    calls.push(cb);
    const updateCallbackDone = Promise.resolve().then(cb);
    if (opts.skip) {
      const err = (): DOMException => new DOMException('Transition was skipped', 'AbortError');
      return { ready: Promise.reject(err()), finished: Promise.reject(err()), updateCallbackDone: updateCallbackDone.then(() => Promise.reject(err())) };
    }
    let done!: () => void;
    const finished = new Promise<void>((r) => { done = r; });
    finish.push(done);
    return { ready: Promise.resolve(), finished, updateCallbackDone };
  });
  return { calls, finish };
}

function reduceMotion(on: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(((q: string) => ({ matches: on && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia);
}

beforeEach(() => { reduceMotion(false); __setMotionStylesReadyForTests(true); });
afterEach(() => {
  delete (document as unknown as Doc).startViewTransition;
  delete document.documentElement.dataset['motionVt'];
  delete document.documentElement.dataset['motionDir'];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('the switch VITE_FEATURE_MOTION_V2', () => {
  it('is opt-in: unset or anything else is off', () => {
    expect(isMotionV2Enabled(undefined)).toBe(false);
    expect(isMotionV2Enabled('')).toBe(false);
    expect(isMotionV2Enabled('false')).toBe(false);
    expect(isMotionV2Enabled('maybe')).toBe(false);
    for (const on of ['true', '1', 'on', 'yes', ' TRUE ']) expect(isMotionV2Enabled(on)).toBe(true);
  });

  it('is declared like the other build switches (env list, Dockerfile, compose, .env.example, self-hosting note), on by default', () => {
    expect(read('frontend/build/optionalEnv.ts')).toContain("'VITE_FEATURE_MOTION_V2'");
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_FEATURE_MOTION_V2=\n/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_MOTION_V2=${VITE_FEATURE_MOTION_V2}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_MOTION_V2: ${FEATURE_MOTION_V2:-true}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_MOTION_V2=true$/m);
    expect(read('docs/SELF-HOSTING.md')).toContain('FEATURE_MOTION_V2');
  });
});

describe('runMotionTransition', () => {
  it('reads the build switch: unset means off, so nothing starts even where the API exists', () => {
    const vt = stubVt();
    const update = vi.fn();
    expect(runMotionTransition('day', update)).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
    expect(vt.calls).toHaveLength(0);
    vi.stubEnv('VITE_FEATURE_MOTION_V2', 'true');
    expect(runMotionTransition('day', vi.fn())).toBe(true);
  });

  it('flag off: the update runs at once, no transition, no attribute, no name: exactly the old behaviour', () => {
    const vt = stubVt();
    const row = document.body.appendChild(document.createElement('li'));
    const update = vi.fn();
    expect(runMotionTransition('reorder', update, { enabled: false, named: () => [row] })).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
    expect(vt.calls).toHaveLength(0);
    expect(document.documentElement.dataset['motionVt']).toBeUndefined();
    expect(row.style.getPropertyValue('view-transition-name')).toBe('');
  });

  it('starts none before styles/motion-v2.css is in the page: its pointer-events rule is what lets the next tap through', async () => {
    const vt = stubVt();
    __setMotionStylesReadyForTests(false);
    const update = vi.fn();
    expect(runMotionTransition('sheet', update, { enabled: true })).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
    expect(vt.calls).toHaveLength(0);
    expect(document.documentElement.dataset['motionVt']).toBeUndefined();
    // The call asked for the sheet; once it is there, the next change moves.
    await vi.waitFor(() => expect(runMotionTransition('sheet', vi.fn(), { enabled: true })).toBe(true));
  });

  it('detects the API: without startViewTransition it falls back to an instant update', () => {
    expect(supportsViewTransitions()).toBe(false);
    const update = vi.fn();
    expect(runMotionTransition('day', update, { enabled: true })).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
    stubVt();
    expect(supportsViewTransitions()).toBe(true);
  });

  it('never starts one with reduced motion or in a hidden tab', () => {
    const vt = stubVt();
    reduceMotion(true);
    const update = vi.fn();
    expect(runMotionTransition('day', update, { enabled: true })).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
    reduceMotion(false);
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    expect(runMotionTransition('day', update, { enabled: true })).toBe(false);
    vis.mockRestore();
    expect(update).toHaveBeenCalledTimes(2);
    expect(vt.calls).toHaveLength(0);
  });

  it('on: scopes the CSS with data-motion-vt and the direction, runs the update once, and cleans up when it ends', async () => {
    const vt = stubVt();
    const update = vi.fn();
    expect(runMotionTransition('day', update, { enabled: true, direction: 'back' })).toBe(true);
    const root = document.documentElement;
    expect(root.dataset['motionVt']).toBe('day');
    expect(root.dataset['motionDir']).toBe('back');
    expect(update).not.toHaveBeenCalled(); // a frame later, inside the transition
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    vt.finish[0]!();
    await vi.waitFor(() => expect(root.dataset['motionVt']).toBeUndefined());
    expect(root.dataset['motionDir']).toBeUndefined();
  });

  it('names the given rows for the move and takes the names back afterwards; too many rows get none', async () => {
    const vt = stubVt();
    const rows = [0, 1, 2].map(() => document.body.appendChild(document.createElement('li')));
    runMotionTransition('reorder', () => undefined, { enabled: true, named: () => rows });
    expect(rows.map((r) => r.style.getPropertyValue('view-transition-name'))).toEqual(['jp-mvt-0', 'jp-mvt-1', 'jp-mvt-2']);
    vt.finish[0]!();
    await vi.waitFor(() => expect(rows[0]!.style.getPropertyValue('view-transition-name')).toBe(''));
    const many = Array.from({ length: 61 }, () => document.body.appendChild(document.createElement('li')));
    runMotionTransition('reorder', () => undefined, { enabled: true, named: () => many });
    expect(many.some((r) => r.style.getPropertyValue('view-transition-name'))).toBe(false);
  });

  it('a skipped transition leaves no unhandled rejection, still runs the update, and clears the attribute', async () => {
    stubVt({ skip: true });
    const seen: unknown[] = [];
    const on = (r: unknown): void => { seen.push(r); };
    process.on('unhandledRejection', on);
    const update = vi.fn();
    runMotionTransition('sheet', update, { enabled: true });
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', on);
    expect(update).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
    expect(document.documentElement.dataset['motionVt']).toBeUndefined();
  });

  it('runs the update exactly once when startViewTransition throws', () => {
    (document as unknown as Doc).startViewTransition = vi.fn(() => { throw new Error('boom'); });
    const update = vi.fn();
    expect(runMotionTransition('day', update, { enabled: true })).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset['motionVt']).toBeUndefined();
  });

  it('gives the focus back when the update moved the focused node and the focus fell to the page', async () => {
    stubVt();
    const list = document.body.appendChild(document.createElement('ul'));
    const a = list.appendChild(document.createElement('li'));
    const b = list.appendChild(document.createElement('li'));
    const btn = b.appendChild(document.createElement('button'));
    btn.focus();
    runMotionTransition('reorder', () => { list.removeChild(b); list.insertBefore(b, a); btn.blur(); }, { enabled: true });
    await vi.waitFor(() => expect(list.firstElementChild).toBe(b));
    expect(document.activeElement).toBe(btn);
  });

  it('the v2 styles are inert without the attribute and sit behind no-preference', () => {
    const css = read('frontend/src/styles/motion-v2.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const body = css.slice(css.indexOf('@media (prefers-reduced-motion: no-preference) {'), css.indexOf('@keyframes'));
    const selectors = [...body.matchAll(/([^{}]+)\{[^{}]*\}/g)].map((m) => m[1]!.trim()).filter((s) => !s.startsWith('@media'));
    expect(selectors.length).toBeGreaterThan(5);
    for (const s of selectors) for (const part of s.split(',')) expect(part.trim(), part).toMatch(/^html\[data-motion-vt/);
  });

  it('the v2 stylesheet is fetched only with the flag on, never imported up front', () => {
    // It is inert without data-motion-vt (above), which only runs with the flag on; a static import put about 0.45 KB
    // gzip on the up-front CSS of every page that loads modules/motion.ts, flag on or off (bundle budget, 2026-12-31).
    const src = read('frontend/src/modules/motion.ts');
    expect(src).not.toMatch(/^import\s+['"]@\/styles\/motion-v2\.css['"]/m);
    expect(src).toMatch(/if \(isMotionV2Enabled\(\)\) loadStyles\(\);/);
    expect(src).toMatch(/void import\('@\/styles\/motion-v2\.css'\)/);
  });
});

describe('day tabs: motionDirection and dayTabTransition', () => {
  it('motionDirection says forward for a later tab, back for an earlier one, nothing when it cannot tell', () => {
    const order = ['a', 'b', 'c'];
    expect(motionDirection(order, 'a', 'c')).toBe('forward');
    expect(motionDirection(order, 'c', 'b')).toBe('back');
    expect(motionDirection(order, null, 'b')).toBeUndefined();
    expect(motionDirection(order, 'b', null)).toBeUndefined();
    expect(motionDirection(order, 'b', 'b')).toBeUndefined();
    expect(motionDirection(order, 'x', 'b')).toBeUndefined();
  });

  it("a scripted click is never animated, even with the switch on: its caller reads the list on the next line", () => {
    vi.stubEnv('VITE_FEATURE_MOTION_V2', 'true');
    const vt = stubVt();
    const apply = vi.fn();
    dayTabTransition(false, apply, ['a', 'b'], 'a', 'b');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(vt.calls).toHaveLength(0);
  });

  it("the person's own tap slides the day in from its side when the switch is on, and is instant when it is off", async () => {
    const vt = stubVt();
    const apply = vi.fn();
    dayTabTransition(true, apply, ['a', 'b'], 'a', 'b');
    expect(apply).toHaveBeenCalledTimes(1); // off: at once
    expect(vt.calls).toHaveLength(0);
    vi.stubEnv('VITE_FEATURE_MOTION_V2', 'true');
    dayTabTransition(true, apply, ['a', 'b'], 'b', 'a');
    expect(vt.calls).toHaveLength(1);
    expect(document.documentElement.dataset['motionVt']).toBe('day');
    expect(document.documentElement.dataset['motionDir']).toBe('back');
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
  });
});

describe('closing a sheet (openSheet) with motion v2', () => {
  type Proto = { showModal?: () => void; close?: () => void };
  const proto = HTMLDialogElement.prototype as unknown as Proto;
  const saved = { showModal: proto.showModal, close: proto.close };
  beforeEach(() => {
    proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
  });
  afterEach(() => { proto.showModal = saved.showModal; proto.close = saved.close; });

  it('the close button slides it out (a frame later), then the focus is back on the opener and onClose ran once', async () => {
    vi.stubEnv('VITE_FEATURE_MOTION_V2', 'true');
    const vt = stubVt();
    const { openSheet } = await import('@/modules/sheet');
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const onClose = vi.fn();
    const sheet = openSheet({ title: 'Sheet', body: document.createElement('div'), onClose });
    sheet.element.querySelector<HTMLButtonElement>('.jp-sheet__close')!.click();
    expect(sheet.element.isConnected).toBe(true); // still there for the old snapshot
    await vi.waitFor(() => expect(vt.calls).toHaveLength(1)); // the motion code is fetched on the first close
    expect(document.documentElement.dataset['motionVt']).toBe('sheet');
    await vi.waitFor(() => expect(sheet.element.isConnected).toBe(false));
    expect(document.activeElement).toBe(opener);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('close() from code stays instant, and so does every close with the switch off', async () => {
    const vt = stubVt();
    const { openSheet } = await import('@/modules/sheet');
    const a = openSheet({ title: 'A', body: document.createElement('div') });
    a.element.querySelector<HTMLButtonElement>('.jp-sheet__close')!.click(); // switch off
    expect(a.element.isConnected).toBe(false);
    vi.stubEnv('VITE_FEATURE_MOTION_V2', 'true');
    const b = openSheet({ title: 'B', body: document.createElement('div') });
    b.close();
    expect(b.element.isConnected).toBe(false);
    expect(vt.calls).toHaveLength(0);
  });
});
