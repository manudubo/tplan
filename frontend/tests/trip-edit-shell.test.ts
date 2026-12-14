// Editor first paint (new-user walkthrough, finding 2): name, dates and a static route skeleton before the trip exists.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { paintEditorShell, removeEditorShell, hideEditorShell } from '@/pages/trip-edit/shell';
import { runPendingCreate } from '@/pages/trip-edit/pendingCreate';
import type { ApiTrip } from '@/types';

const trip = { name: 'Lisbon spring', start_date: '2027-04-10', end_date: '2027-04-17' };

beforeEach(() => {
  document.body.innerHTML = '<main id="main-content"><h1 id="trip-name-heading">Loading trip…</h1><div id="te-workspace" hidden><div id="te-view"></div></div></main>';
});

describe('editor shell', () => {
  it('shows the typed name and dates and a static skeleton at once', () => {
    paintEditorShell(trip);
    expect(document.getElementById('trip-name-heading')!.textContent).toBe('Lisbon spring');
    expect(document.getElementById('te-workspace')!.hasAttribute('hidden')).toBe(false);
    expect(document.querySelector('.te-shell-dates')!.textContent).toContain('Apr 2027');
    expect(document.querySelectorAll('.te-shell-row.skeleton')).toHaveLength(3);
    expect(document.querySelector('.te-shell-rows')!.getAttribute('aria-hidden')).toBe('true');
  });

  it('is idempotent and goes away when the editor mounts', () => {
    paintEditorShell(null);
    paintEditorShell(trip);
    expect(document.querySelectorAll('#te-shell')).toHaveLength(1);
    removeEditorShell();
    expect(document.getElementById('te-shell')).toBeNull();
    expect(document.getElementById('te-workspace')!.hasAttribute('data-shell')).toBe(false);
  });

  it('while creating, the status is one line inside the skeleton (no second heading); a failure swaps in the card', async () => {
    const shell = paintEditorShell(trip)!;
    let fail!: (e: unknown) => void;
    const create = vi.fn(() => new Promise<ApiTrip>((_, rej) => { fail = rej; }));
    runPendingCreate(document.getElementById('main-content')!, { ...trip, description: null }, {
      create, onCreated: vi.fn(), onBack: vi.fn(), statusHost: shell.statusHost, onFailed: hideEditorShell,
    });
    const line = document.getElementById('te-creating')!;
    expect(shell.statusHost.contains(line)).toBe(true);
    expect(line.querySelector('h1')).toBeNull();
    expect(line.querySelector('[role="status"]')!.textContent).toBe('Creating your trip');
    fail(new TypeError('Failed to fetch'));
    await vi.waitFor(() => expect(document.getElementById('te-creating-error')).not.toBeNull());
    expect(document.getElementById('te-workspace')!.hasAttribute('hidden')).toBe(true);
    expect(document.getElementById('te-creating')!.textContent).toContain('Lisbon spring');
  });

  // Audit UX-02 / 15-estado "dos h1 en la pantalla creando": the failure card added its own h1 ("We couldn't create the
  // trip") above the editor bar, whose h1 already holds the trip's name. One h1 now (the name), the card's title is an h2
  // under the bar, and the card is still named by its title.
  it('the creating screen keeps one h1, the trip name, with the card titled by an h2 under the bar', async () => {
    document.body.innerHTML = '<main id="main-content"><header class="te-bar"><a href="dashboard.html">My trips</a><h1 id="trip-name-heading">Loading trip…</h1></header><div id="te-workspace" hidden><div id="te-view"></div></div></main>';
    const main = document.getElementById('main-content')!;
    const shell = paintEditorShell(trip)!;
    const create = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    runPendingCreate(main, { ...trip, description: null }, { create, onCreated: vi.fn(), onBack: vi.fn(), statusHost: shell.statusHost, onFailed: hideEditorShell });
    await vi.waitFor(() => expect(document.getElementById('te-creating-error')).not.toBeNull());
    const h1s = [...document.querySelectorAll('h1')];
    expect(h1s.map((h) => h.textContent)).toEqual(['Lisbon spring']);
    const card = document.getElementById('te-creating')!;
    const title = document.getElementById(card.getAttribute('aria-labelledby')!)!;
    expect(title.tagName).toBe('H2');
    expect(title.textContent).toBe("We couldn't create the trip");
    expect(document.activeElement).toBe(title);
    expect(card.previousElementSibling?.classList.contains('te-bar')).toBe(true);
  });

  it('without a shell to hold the status line, the working card also titles itself with an h2', () => {
    document.body.innerHTML = '<main id="main-content"><header class="te-bar"><h1 id="trip-name-heading">Lisbon spring</h1></header></main>';
    runPendingCreate(document.getElementById('main-content')!, { ...trip, description: null }, { create: () => new Promise<ApiTrip>(() => {}), onCreated: vi.fn(), onBack: vi.fn() });
    expect(document.querySelectorAll('h1')).toHaveLength(1);
    expect(document.querySelector('#te-creating h2')?.textContent).toBe('Creating your trip');
  });
});
