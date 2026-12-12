// V4-05: optimistic create. The dashboard stores the typed values and navigates at once; the editor creates the trip in the
// background and opens it, or shows a designed error with Try again that keeps the input.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clearPendingTrip, markPendingSent, PENDING_KEY, PENDING_MAX_AGE_MS, readPendingTrip, stashPendingTrip } from '@/modules/pendingTrip';
import { isOptimisticCreateEnabled } from '@/modules/optimisticCreateFlag';
import { runPendingCreate } from '@/pages/trip-edit/pendingCreate';
import type { ApiTrip } from '@/types';

const pending = { name: 'Lisbon', description: null, start_date: '2027-05-01', end_date: '2027-05-05' };
const made = { id: 42, name: 'Lisbon', destinations: [] } as unknown as ApiTrip;

beforeEach(() => { window.sessionStorage.clear(); document.body.innerHTML = '<main id="main-content"><div id="te-workspace" hidden></div></main>'; });
afterEach(() => { vi.restoreAllMocks(); });

describe('pendingTrip stash', () => {
  it('round-trips the typed values and clears them', () => {
    expect(stashPendingTrip(pending)).toBe(true);
    expect(readPendingTrip()).toEqual({ ...pending, sent: false });
    markPendingSent();
    expect(readPendingTrip()?.sent).toBe(true);
    clearPendingTrip();
    expect(readPendingTrip()).toBeNull();
  });
  it('ignores a stash older than ten minutes and malformed ones', () => {
    stashPendingTrip(pending, 1_000);
    expect(readPendingTrip(1_000 + PENDING_MAX_AGE_MS + 1)).toBeNull();
    window.sessionStorage.setItem(PENDING_KEY, '{not json');
    expect(readPendingTrip()).toBeNull();
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ name: '', at: Date.now() }));
    expect(readPendingTrip()).toBeNull();
  });
  it('blocked storage reports false so the dashboard falls back to creating the trip itself', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(stashPendingTrip(pending)).toBe(false);
  });
});

describe('flag', () => {
  it('is on unless switched off', () => {
    expect(isOptimisticCreateEnabled('')).toBe(true); // unset in a real build; the test config sets it to off
    expect(isOptimisticCreateEnabled('off')).toBe(false);
    expect(isOptimisticCreateEnabled('false')).toBe(false);
    expect(isOptimisticCreateEnabled('1')).toBe(true);
  });
});

describe('runPendingCreate', () => {
  const host = (): HTMLElement => document.getElementById('main-content')!;

  it('shows the name and dates at once, creates in the background, then hands the trip over and removes itself', async () => {
    stashPendingTrip(pending);
    let release!: (t: ApiTrip) => void;
    const create = vi.fn(() => new Promise<ApiTrip>((r) => { release = r; }));
    const onCreated = vi.fn();
    runPendingCreate(host(), pending, { create, onCreated, onBack: vi.fn() });
    const screen = document.getElementById('te-creating')!;
    // The card titles itself with an h2: the page's one h1 is the trip name in the editor bar (two h1 before, UX-02).
    expect(screen.querySelector('h2')?.textContent).toBe('Creating your trip');
    expect(screen.textContent).toContain('Lisbon');
    expect(screen.querySelector('[role="status"]')).not.toBeNull();
    expect(readPendingTrip()?.sent).toBe(true); // a reload now will not create a second trip
    release(made);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith(made));
    expect(document.getElementById('te-creating')).toBeNull();
    expect(readPendingTrip()).toBeNull();
  });

  it('on failure: the sentence of its kind, the input kept, Try again creates exactly once more', async () => {
    stashPendingTrip(pending);
    const create = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(made);
    const onCreated = vi.fn();
    runPendingCreate(host(), pending, { create, onCreated, onBack: vi.fn() });
    await vi.waitFor(() => expect(document.getElementById('te-creating-error')).not.toBeNull());
    const error = document.getElementById('te-creating-error')!;
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toMatch(/What you typed is kept\.$/);
    expect(document.getElementById('te-creating')!.textContent).toContain('Lisbon');
    expect(readPendingTrip()?.name).toBe('Lisbon'); // still stored
    expect(onCreated).not.toHaveBeenCalled();
    const retry = document.getElementById('te-creating-retry') as HTMLButtonElement;
    retry.click(); retry.click();
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('UX-02: a rate limit says the real wait and holds Try again until the Retry-After has passed', async () => {
    vi.useFakeTimers();
    try {
      const limited = Object.assign(new Error('rate'), { status: 429, retryAfterSec: 198 });
      const create = vi.fn().mockRejectedValueOnce(limited).mockResolvedValueOnce(made);
      runPendingCreate(host(), pending, { create, onCreated: vi.fn(), onBack: vi.fn() });
      await vi.waitFor(() => expect(document.getElementById('te-creating-error')).not.toBeNull());
      expect(document.getElementById('te-creating-error')!.textContent).toMatch(/^Too many requests\. You can try again in 4 minutes \(.+\)\. What you typed is kept\.$/);
      const retry = document.getElementById('te-creating-retry') as HTMLButtonElement;
      expect(retry.disabled).toBe(true);
      expect(retry.textContent).toBe('Try again in 4 min');
      vi.advanceTimersByTime(197_000);
      expect(retry.disabled).toBe(true);
      vi.advanceTimersByTime(1_000);
      expect(retry.disabled).toBe(false);
      expect(retry.textContent).toBe('Try again');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Back to dashboard is offered on the error', async () => {
    const onBack = vi.fn();
    runPendingCreate(host(), pending, { create: vi.fn().mockRejectedValue(new Error('x')), onCreated: vi.fn(), onBack });
    await vi.waitFor(() => expect(document.getElementById('te-creating-retry')).not.toBeNull());
    (document.querySelectorAll('.te-creating-actions button')[1] as HTMLButtonElement).click();
    expect(onBack).toHaveBeenCalled();
  });

  it('a reload while the request was in flight does not create again unasked', () => {
    const create = vi.fn();
    runPendingCreate(host(), { ...pending, sent: true }, { create, onCreated: vi.fn(), onBack: vi.fn() });
    expect(create).not.toHaveBeenCalled();
    expect(document.getElementById('te-creating-error')?.textContent).toContain('cannot tell whether "Lisbon" was created');
    expect(document.getElementById('te-creating-retry')).not.toBeNull();
  });
});
