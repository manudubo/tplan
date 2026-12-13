// WP-11: the words and the screens of the change queue: the one status line, the list, the "Change in conflict" card, the
// three sheets and the quick actions of the Today card.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setLocale } from '@/i18n/locale';
import type { OutboxEntry } from '@/modules/changeQueue/outbox';
import type { SyncSnapshot } from '@/modules/changeQueue/sync';
import { counts, entryText, reasonText, statusText } from '@/modules/changeQueue/status';
import { mountQueueUi } from '@/modules/changeQueue/ui';
import type { QueueController } from '@/modules/changeQueue/index';
import { conversionLine, expenseProblem, openAddHere, openEditNote, openQuickExpense, type SheetEnv } from '@/modules/changeQueue/sheets';
import { apiDayForKey, shareLinkFor, whereToday } from '@/modules/changeQueue/context';
import { createTodayExtras, overlayFor } from '@/modules/changeQueue/tools';
import { renderTodayNow } from '@/modules/todayNowCard';
import type { ApiDestination, ApiTrip } from '@/types';

const entry = (over: Partial<OutboxEntry> = {}): OutboxEntry => ({
  v: 1, id: `key-${Math.random().toString(36).slice(2, 10)}`, sub: 'u1', tripId: '7', seq: 1, kind: 'activity.create', target: { destId: '1', dayId: '2' },
  payload: { name: 'Ramen' }, ifMatch: null, base: null, name: 'Ramen', createdAt: 1, attempts: 0, nextAttemptAt: 0, state: 'pending', error: null, theirs: null, ...over,
});
const snap = (over: Partial<SyncSnapshot> = {}): SyncSnapshot => ({ entries: [], running: false, auth: false, offline: false, lastSent: 0, storage: 'ok', ...over });

afterEach(() => { setLocale('en'); document.body.innerHTML = ''; vi.restoreAllMocks(); });

describe('the status line', () => {
  it('says the count in plain words, once', () => {
    const entries = [entry(), entry()];
    expect(statusText({ snapshot: snap({ entries }), online: true, lost: 0 })).toBe('2 changes waiting to send.');
    expect(statusText({ snapshot: snap({ entries: [entry()] }), online: true, lost: 0 })).toBe('1 change waiting to send.');
  });

  it('offline: adds that they go out when the connection is back', () => {
    expect(statusText({ snapshot: snap({ entries: [entry(), entry()] }), online: false, lost: 0 })).toBe(
      '2 changes waiting to send. They go out as soon as you are back online.',
    );
  });

  it('online but the server did not answer: says it will try again', () => {
    expect(statusText({ snapshot: snap({ entries: [entry()], offline: true }), online: true, lost: 0 })).toBe('1 change waiting to send. The server did not answer. Trying again soon.');
  });

  it('a session that ended: "Sign in to send N changes"', () => {
    expect(statusText({ snapshot: snap({ entries: [entry(), entry()], auth: true }), online: true, lost: 0 })).toBe('Sign in to send 2 changes.');
  });

  it('sending, then sent', () => {
    expect(statusText({ snapshot: snap({ entries: [entry()], running: true }), online: true, lost: 0 })).toBe('Sending 1 change...');
    expect(statusText({ snapshot: snap({ lastSent: 3 }), online: true, lost: 0 })).toBe('Sent 3 changes.');
  });

  it('conflicts and refusals are counted apart, and "sent" does not hide them', () => {
    const entries = [entry({ state: 'conflict' }), entry({ state: 'failed' }), entry({ state: 'failed' })];
    expect(statusText({ snapshot: snap({ entries, lastSent: 2 }), online: true, lost: 0 })).toBe('1 change is in conflict. Choose what to keep. 2 changes could not be sent.');
    expect(counts(entries)).toEqual({ pending: 0, conflict: 1, failed: 2 });
  });

  it('a storage the browser removed is said, honestly', () => {
    expect(statusText({ snapshot: snap(), online: true, lost: 2 })).toBe('This device removed 2 unsent changes before they were sent. Add them again.');
    expect(statusText({ snapshot: snap({ storage: 'failed' }), online: true, lost: 0 })).toContain('cannot keep changes on the device');
  });

  it('nothing to say is an empty line', () => {
    expect(statusText({ snapshot: snap(), online: true, lost: 0 })).toBe('');
  });

  it('is in Spanish too (voseo)', () => {
    setLocale('es');
    expect(statusText({ snapshot: snap({ entries: [entry(), entry()] }), online: false, lost: 0 })).toBe('2 cambios esperando para enviarse. Salen apenas vuelvas a tener conexión.');
    expect(statusText({ snapshot: snap({ entries: [entry()], auth: true }), online: true, lost: 0 })).toBe('Iniciá sesión para enviar 1 cambio.');
  });

  it('one line per change, in words', () => {
    expect(entryText(entry())).toBe('Place: Ramen');
    expect(entryText(entry({ kind: 'activity.update', name: 'Fushimi Inari' }))).toBe('Note on Fushimi Inari');
    expect(entryText(entry({ kind: 'expense.create', payload: { amount_minor: 1500, currency: 'JPY', category: 'food' } }))).toMatch(/^Expense: .*1,500.*, Food$/);
  });

  it('why a refused change was refused', () => {
    const failed = (status: number, code: string): OutboxEntry => entry({ state: 'failed', error: { status, code, at: 1 } });
    expect(reasonText(failed(404, 'not_found'))).toContain('deleted');
    expect(reasonText(failed(403, 'forbidden'))).toBe('You can no longer change this trip.');
    expect(reasonText(failed(403, 'email_not_verified'))).toContain('Verify your e-mail');
    expect(reasonText(failed(422, 'validation_error'))).toBe('The server did not accept this change.');
  });
});

function fakeController(initial: SyncSnapshot) {
  let current = initial;
  const listeners = new Set<(s: SyncSnapshot) => void>();
  const engine = {
    snapshot: () => current,
    subscribe: (l: (s: SyncSnapshot) => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    flush: vi.fn(async () => undefined),
    discard: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    resolve: vi.fn(async () => undefined),
  };
  const controller = { engine, snapshot: () => current, lost: () => 0 } as unknown as QueueController;
  return { controller, engine, set(next: SyncSnapshot) { current = next; listeners.forEach((l) => l(next)); } };
}

describe('the queue section', () => {
  function mount(initial: SyncSnapshot, online = true) {
    const root = document.createElement('section');
    document.body.append(root);
    const f = fakeController(initial);
    const signIn = vi.fn();
    const onSent = vi.fn();
    const ui = mountQueueUi({ root, controller: f.controller, signIn, onSent, isOnline: () => online });
    return { root, f, signIn, onSent, ui };
  }

  it('is hidden when there is nothing to say', () => {
    expect(mount(snap()).root.hidden).toBe(true);
  });

  it('the status is a live region and the count is written there only', () => {
    const { root } = mount(snap({ entries: [entry(), entry()] }));
    const status = root.querySelector('[role="status"]')!;
    expect(status.textContent).toBe('2 changes waiting to send.');
    expect(root.textContent!.match(/2 changes/g)).toHaveLength(1);
    expect(root.hidden).toBe(false);
  });

  it('one row per change with Discard, named for what it discards', () => {
    const { root, f } = mount(snap({ entries: [entry({ name: 'Ramen' }), entry({ kind: 'expense.create', payload: { amount_minor: 900, currency: 'JPY', category: 'food' } })] }));
    const rows = root.querySelectorAll('.change-queue-item');
    expect(rows).toHaveLength(2);
    const discard = root.querySelector<HTMLButtonElement>('.change-queue-row-actions button')!;
    expect(discard.getAttribute('aria-label')).toBe('Discard: Place: Ramen');
    discard.click();
    expect(f.engine.discard).toHaveBeenCalledOnce();
  });

  it('Send now is aria-disabled (still focusable) while offline, and sends when online', () => {
    const off = mount(snap({ entries: [entry()] }), false);
    const sendOff = off.root.querySelector<HTMLButtonElement>('.change-queue-actions button')!;
    expect(sendOff.getAttribute('aria-disabled')).toBe('true');
    sendOff.click();
    expect(off.f.engine.flush).not.toHaveBeenCalled();
    document.body.innerHTML = '';
    const on = mount(snap({ entries: [entry()] }), true);
    on.root.querySelector<HTMLButtonElement>('.change-queue-actions button')!.click();
    expect(on.f.engine.flush).toHaveBeenCalledWith({ force: true });
  });

  it('after a 401 the button is Sign in, not Send now', () => {
    const { root, signIn } = mount(snap({ entries: [entry(), entry()], auth: true }));
    expect(root.querySelector('[role="status"]')!.textContent).toBe('Sign in to send 2 changes.');
    const button = root.querySelector<HTMLButtonElement>('.change-queue-actions button')!;
    expect(button.textContent).toBe('Sign in');
    button.click();
    expect(signIn).toHaveBeenCalledOnce();
  });

  it('a refused change says why and offers Try again; a deleted place does not (nothing to retry)', () => {
    const { root, f } = mount(snap({ entries: [entry({ state: 'failed', error: { status: 422, code: 'x', at: 1 } }), entry({ state: 'failed', error: { status: 404, code: 'not_found', at: 1 } })] }));
    const items = root.querySelectorAll('.change-queue-item');
    expect(items[0]!.textContent).toContain('Not sent');
    expect(items[0]!.textContent).toContain('The server did not accept this change.');
    expect(items[0]!.textContent).toContain('Try again');
    expect(items[1]!.textContent).toContain('deleted');
    expect(items[1]!.textContent).not.toContain('Try again');
    (items[0]!.querySelectorAll('button')[0] as HTMLButtonElement).click();
    expect(f.engine.retry).toHaveBeenCalledOnce();
  });

  it('the "Change in conflict" card shows both versions and offers three outcomes', () => {
    const conflict = entry({ kind: 'activity.update', name: 'Fushimi Inari', state: 'conflict', payload: { notes: 'Bring cash' }, theirs: { version: 5, fields: { notes: 'Meet at 10' } } });
    const { root, f } = mount(snap({ entries: [conflict] }));
    const card = root.querySelector('.change-queue-conflict')!;
    expect(card.querySelector('h3')!.textContent).toBe('Change in conflict');
    expect(card.textContent).toContain('Nothing was overwritten');
    const versions = [...card.querySelectorAll('.change-queue-version')].map((v) => v.textContent);
    expect(versions).toEqual(['Their versionMeet at 10', 'Your versionBring cash']);
    const buttons = [...card.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Keep mine', 'Keep theirs', 'Keep both']);
    // Each button names the place and is described by its own consequence.
    expect(buttons[0]!.getAttribute('aria-label')).toBe('Keep mine: Fushimi Inari');
    expect(document.getElementById(buttons[1]!.getAttribute('aria-describedby')!)!.textContent).toBe('Drops your change.');
    buttons[0]!.click();
    buttons[1]!.click();
    buttons[2]!.click();
    expect((f.engine.resolve.mock.calls as unknown as unknown[][]).map((c) => c[1])).toEqual(['mine', 'theirs', 'both']);
  });

  it('an empty side of the conflict reads "(empty)", not a blank', () => {
    const conflict = entry({ kind: 'activity.update', state: 'conflict', payload: { notes: null }, theirs: { version: 5, fields: { notes: 'x' } } });
    const { root } = mount(snap({ entries: [conflict] }));
    expect(root.querySelectorAll('.change-queue-version dd')[1]!.textContent).toBe('(empty)');
  });

  it('follows the engine: the list and the status change without rebuilding under a focused button', () => {
    const { root, f } = mount(snap({ entries: [entry()] }));
    f.set(snap({ entries: [] }));
    expect(root.hidden).toBe(true);
    f.set(snap({ entries: [entry(), entry(), entry()] }));
    expect(root.querySelector('[role="status"]')!.textContent).toBe('3 changes waiting to send.');
    expect(root.querySelectorAll('.change-queue-item')).toHaveLength(3);
  });

  it('tells the page when a run sent something, so it can refresh the trip', () => {
    const { f, onSent } = mount(snap({ entries: [entry()], running: true }));
    f.set(snap({ entries: [], running: false, lastSent: 1 }));
    expect(onSent).toHaveBeenCalledOnce();
  });

  it('builds user text with textContent only', () => {
    const { root } = mount(snap({ entries: [entry({ name: '<img src=x onerror=alert(1)>' })] }));
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('<img src=x');
  });
});

// ---------------------------------------------------------------------------
// The sheets
// ---------------------------------------------------------------------------

const where = { destId: '1', dayId: '2', dayKey: '2026-03-02', dayLabel: 'Mar 2', city: 'Kyoto', placeCount: 3, rows: [] };

function env(over: Partial<SheetEnv> = {}): SheetEnv & { enqueue: ReturnType<typeof vi.fn> } {
  const enqueue = vi.fn(async (c: unknown) => ({ id: 'key-sheet-001', ...(c as object) }));
  return {
    controller: { enqueue, snapshot: () => snap() } as unknown as QueueController,
    tripId: '7', where, today: '2026-03-02', baseCurrency: 'EUR', rates: [{ currency: 'JPY', rate_e8: 620000, as_of: '2026-03-01' }],
    opener: null, editorHref: 'trip-edit.html?tripId=7', isOnline: () => true, enqueue, ...over,
  };
}
const sheet = (): HTMLElement => document.querySelector('.jp-sheet')!;
const q = <T extends HTMLElement>(sel: string): T => sheet().querySelector<T>(sel)!;
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('Add a place here', () => {
  beforeEach(() => localStorage.clear());

  it('says why the location is used BEFORE anything is asked, and asks only after the tap', () => {
    const locate = vi.fn();
    openAddHere(env({ locate }));
    expect(sheet().textContent).toContain('Used once to put a pin where you are. Not stored or sent.');
    expect(sheet().textContent).toContain('its pin is saved with it');
    expect(locate).not.toHaveBeenCalled();
    expect(q('.cq-locate').getAttribute('aria-describedby')).toBe('cq-add-reason');
  });

  it('one tap on Use my location asks once; the pin shows where and how close, and can be removed', async () => {
    const locate = vi.fn(async () => ({ ok: true as const, lat: 35.011637, lng: 135.768029, accuracyM: 18 }));
    openAddHere(env({ locate }));
    q<HTMLButtonElement>('.cq-locate').click();
    await tick();
    expect(locate).toHaveBeenCalledTimes(1);
    expect(q('.cq-geo-status').textContent).toBe('Pin set at 35.01164, 135.76803 (about 18 m).');
    q<HTMLButtonElement>('.cq-unpin').click();
    expect(q('.cq-geo-status').textContent).toBe('');
    expect(q<HTMLButtonElement>('.cq-locate').hidden).toBe(false);
  });

  it.each([
    ['denied', 'Location is blocked for this site'],
    ['unavailable', 'could not work out where it is'],
    ['timeout', 'took too long'],
    ['unsupported', 'cannot share its location'],
  ] as const)('%s: a sentence with a way forward, and the place can still be added by name', async (reason, text) => {
    openAddHere(env({ locate: async () => ({ ok: false, reason }) }));
    q<HTMLButtonElement>('.cq-locate').click();
    await tick();
    expect(q('.cq-error').textContent).toContain(text);
    expect(q('.cq-error').textContent).toMatch(/by name|Try again/);
    expect(q<HTMLAnchorElement>('.cq-editor-link').getAttribute('href')).toBe('trip-edit.html?tripId=7');
  });

  it('adds a place by name: queued for the day, after the places already there, no coordinates', async () => {
    const e = env();
    openAddHere(e);
    q<HTMLInputElement>('#cq-add-name').value = '  Ichiran Ramen ';
    q<HTMLButtonElement>('.cq-submit').click();
    await tick();
    expect(e.enqueue).toHaveBeenCalledWith({ kind: 'activity.create', tripId: '7', target: { destId: '1', dayId: '2' }, payload: { name: 'Ichiran Ramen', order_index: 3 }, name: 'Ichiran Ramen' });
    expect(document.querySelector('.jp-sheet')).toBeNull(); // the sheet closed
  });

  it('with a pin the coordinates go with the place and nothing else of the reading does', async () => {
    const e = env({ locate: async () => ({ ok: true, lat: 35.0116, lng: 135.768, accuracyM: 9 }) });
    openAddHere(e);
    q<HTMLButtonElement>('.cq-locate').click();
    await tick();
    q<HTMLButtonElement>('.cq-submit').click();
    await tick();
    const call = e.enqueue.mock.calls[0]![0] as { payload: Record<string, unknown> };
    expect(call.payload).toEqual({ name: 'Pinned place', order_index: 3, lat: 35.0116, lng: 135.768 });
    expect(JSON.stringify(call)).not.toContain('accuracy');
  });

  it('needs a name or a pin', async () => {
    const e = env();
    openAddHere(e);
    q<HTMLButtonElement>('.cq-submit').click();
    expect(q('.cq-error').textContent).toBe('Write a name or set a pin.');
    expect(e.enqueue).not.toHaveBeenCalled();
  });

  it('a phone with no room says so and keeps the sheet open (nothing was saved)', async () => {
    const e = env();
    e.enqueue.mockRejectedValueOnce(Object.assign(new Error('quota'), { name: 'EnqueueError', kind: 'quota' }));
    openAddHere(e);
    q<HTMLInputElement>('#cq-add-name').value = 'Ramen';
    q<HTMLButtonElement>('.cq-submit').click();
    await tick();
    expect(sheet()).not.toBeNull();
    expect(q('.cq-error').textContent).toMatch(/no room|cannot keep/);
  });
});

describe('quick expense', () => {
  beforeEach(() => localStorage.clear());

  it('converts with the saved rate and says when there is none', () => {
    expect(conversionLine(1500, 'JPY', 'EUR', [{ currency: 'JPY', rate_e8: 620000, as_of: 'x' }])).toMatch(/^About .*9\.30.* at your saved exchange rate\.$/);
    expect(conversionLine(1500, 'CAD', 'EUR', [])).toBe('No saved exchange rate for CAD. The expense is kept and counted once you set one.');
    expect(conversionLine(1500, 'EUR', 'EUR', [])).toBe('');
    expect(conversionLine(1500, 'JPY', null, [])).toBe('');
  });

  it('names what is wrong with an amount', () => {
    expect(expenseProblem('empty')).toBe('Write an amount like 1500 or 12.50.');
    expect(expenseProblem('too_many_decimals')).toBe('This currency does not use that many decimals.');
    expect(expenseProblem('too_large')).toBe('That amount is too large.');
  });

  it('saves amount, category and the last currency in one tap, today\'s date, queued', async () => {
    const e = env();
    openQuickExpense(e);
    q<HTMLInputElement>('#cq-exp-amount').value = '1500';
    q<HTMLSelectElement>('#cq-exp-currency').value = 'JPY';
    q<HTMLInputElement>('input[value="transport"]').checked = true;
    q<HTMLButtonElement>('.cq-submit').click();
    await tick();
    expect(e.enqueue).toHaveBeenCalledWith({
      kind: 'expense.create', tripId: '7', target: {},
      payload: { kind: 'actual', category: 'transport', description: 'Transport', amount_minor: 1500, currency: 'JPY', paid_on: '2026-03-02' },
      name: 'Transport',
    });
    // Last used: the next sheet starts on the same currency and category.
    document.body.innerHTML = '';
    openQuickExpense(env());
    expect(q<HTMLSelectElement>('#cq-exp-currency').value).toBe('JPY');
    expect(q<HTMLInputElement>('input[value="transport"]').checked).toBe(true);
  });

  it('starts on the trip\'s main currency, else yen, and shows the conversion as the person types', () => {
    openQuickExpense(env({ baseCurrency: null }));
    expect(q<HTMLSelectElement>('#cq-exp-currency').value).toBe('JPY');
    document.body.innerHTML = '';
    openQuickExpense(env());
    const select = q<HTMLSelectElement>('#cq-exp-currency');
    select.value = 'JPY';
    q<HTMLInputElement>('#cq-exp-amount').value = '1500';
    q<HTMLInputElement>('#cq-exp-amount').dispatchEvent(new Event('input'));
    expect(q('.cq-about').textContent).toContain('9.30');
  });

  it('names the currencies in the page\'s language (FM1-19)', () => {
    setLocale('es');
    openQuickExpense(env());
    const jpy = Array.from(q<HTMLSelectElement>('#cq-exp-currency').options).find((o) => o.value === 'JPY')!;
    expect(jpy.textContent).toBe(`JPY - ${new Intl.DisplayNames(['es'], { type: 'currency' }).of('JPY')}`);
    expect(jpy.textContent).not.toMatch(/Japanese/);
  });

  it('refuses a bad amount without queueing, and keeps the person where they were', () => {
    const e = env();
    openQuickExpense(e);
    q<HTMLInputElement>('#cq-exp-amount').value = 'abc';
    q<HTMLButtonElement>('.cq-submit').click();
    expect(q('.cq-error').textContent).toBe('Write an amount like 1500 or 12.50.');
    expect(e.enqueue).not.toHaveBeenCalled();
  });

  it('what for (optional) becomes the description', async () => {
    const e = env();
    openQuickExpense(e);
    q<HTMLInputElement>('#cq-exp-amount').value = '900';
    q<HTMLInputElement>('#cq-exp-what').value = 'Coffee';
    q<HTMLButtonElement>('.cq-submit').click();
    await tick();
    expect((e.enqueue.mock.calls[0]![0] as { payload: { description: string } }).payload.description).toBe('Coffee');
  });
});

describe('edit note', () => {
  const target = { actId: '9', name: 'Fushimi Inari', notes: 'Early', version: 4 };

  it('queues a PATCH with the version the person saw and the notes as they were', async () => {
    const e = env();
    openEditNote(e, target);
    q<HTMLTextAreaElement>('#cq-note-text').value = 'Early, bring cash';
    q<HTMLButtonElement>('.cq-submit').click();
    await tick();
    expect(e.enqueue).toHaveBeenCalledWith({
      kind: 'activity.update', tripId: '7', target: { destId: '1', dayId: '2', actId: '9' }, payload: { notes: 'Early, bring cash' }, ifMatch: 4, base: { notes: 'Early' }, name: 'Fushimi Inari',
    });
  });

  it('an unchanged note queues nothing', () => {
    const e = env();
    openEditNote(e, target);
    q<HTMLButtonElement>('.cq-submit').click();
    expect(q('.cq-error').textContent).toBe('Nothing changed.');
    expect(e.enqueue).not.toHaveBeenCalled();
  });

  it('one waiting note per place', () => {
    const e = env({ controller: { enqueue: vi.fn(), snapshot: () => snap({ entries: [entry({ kind: 'activity.update', target: { actId: '9' } })] }) } as unknown as QueueController });
    openEditNote(e, target);
    q<HTMLTextAreaElement>('#cq-note-text').value = 'other';
    q<HTMLButtonElement>('.cq-submit').click();
    expect(q('.cq-error').textContent).toContain('already has a note waiting');
  });

  it('an emptied note is sent as null (the server clears it)', async () => {
    const e = env();
    openEditNote(e, target);
    q<HTMLTextAreaElement>('#cq-note-text').value = '   ';
    q<HTMLButtonElement>('.cq-submit').click();
    await tick();
    expect((e.enqueue.mock.calls[0]![0] as { payload: unknown }).payload).toEqual({ notes: null });
  });
});

// ---------------------------------------------------------------------------
// The Today card
// ---------------------------------------------------------------------------

const stop = {
  id: '1', trip_id: '7', city_name: 'Kyoto', country: 'Japan', start_date: '2026-03-01', end_date: '2026-03-03', lat: 35.01, lng: 135.76, zoom_level: 12, order_index: 0, version: 1,
  days: [
    {
      id: '2', date: '2026-03-02', label: null, color_hex: null, order_index: 0, version: 1,
      activities: [
        { id: '9', name: 'Fushimi Inari', lat: 34.967, lng: 135.773, notes: 'Early', is_optional: false, is_generic: false, maps_url: null, order_index: 0, time: null, version: 4 },
        { id: '10', name: 'Nishiki Market', lat: 35.005, lng: 135.764, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: 1, time: null, version: 1 },
      ],
    },
  ],
} as unknown as ApiDestination;
const trip = { id: '7', name: 'Japan', destinations: [stop], role: 'owner' } as unknown as ApiTrip;
const NOW = (): Date => new Date(2026, 2, 2, 12, 0);

describe('where today is', () => {
  it('finds the API day behind the card\'s day key, like the adapter does', () => {
    expect(apiDayForKey(stop, '2026-03-02')?.id).toBe('2');
    expect(apiDayForKey(stop, '2026-03-09')).toBeNull();
    const dup = { ...stop, days: [stop.days[0]!, { ...stop.days[0]!, id: '3' }] } as unknown as ApiDestination;
    expect(apiDayForKey(dup, '2026-03-02#3')?.id).toBe('3');
    const undated = { ...stop, days: [{ ...stop.days[0]!, id: '5', date: undefined }] } as unknown as ApiDestination;
    expect(apiDayForKey(undated, '5')?.id).toBe('5');
  });

  it('whereToday gives the ids a new place needs and how many places the day has', () => {
    expect(whereToday(stop, '2026-03-02', 'Mar 2')).toMatchObject({ destId: '1', dayId: '2', city: 'Kyoto', placeCount: 2 });
    expect(whereToday(stop, '2026-03-09', 'x')).toBeNull();
  });

  it('shares the Apple Maps link where it is the device\'s app, else Google, and none for a generic place', () => {
    const place = { id: '9', name: 'Fushimi Inari', coords: [34.967, 135.773] as [number, number], notes: null };
    expect(shareLinkFor(place, 'Kyoto', false)).toMatch(/^https:\/\/www\.google\.com\/maps\/search\//);
    expect(shareLinkFor(place, 'Kyoto', true)).toMatch(/^https:\/\/maps\.apple\.com\//);
    expect(shareLinkFor({ ...place, isGeneric: true }, 'Kyoto', false)).toBeNull();
  });
});

function fakeQueue(entries: OutboxEntry[]): QueueController {
  return { snapshot: () => snap({ entries }), enqueue: vi.fn(), engine: {} } as unknown as QueueController;
}

describe('the Today card with the queue', () => {
  const host = (): HTMLElement => document.body.appendChild(document.createElement('div'));

  it('without the queue the card has no quick actions (the WP-09 card)', () => {
    const h = host();
    renderTodayNow(h, { trip, stop, now: NOW, appleMaps: false })();
    expect(h.querySelector('.cq-tools')).toBeNull();
    expect(h.textContent).not.toContain('Waiting to send');
  });

  it('adds one row of quick actions for the owner: place, expense, note, share, keep screen on', () => {
    const h = host();
    const extras = createTodayExtras({ controller: fakeQueue([]), sub: 'u1', now: NOW, wake: { enable: async () => 'on', disable: async () => undefined, status: () => 'off', dispose: () => undefined } });
    renderTodayNow(h, { trip, stop, now: NOW, appleMaps: false, extras })();
    const tools = h.querySelector('.cq-tools')!;
    expect(tools.getAttribute('aria-label')).toBe('Quick actions');
    expect([...tools.querySelectorAll('button.cq-tool')].map((b) => b.textContent)).toEqual(['Add a place here', 'Add an expense', 'Edit note', 'Share this place']);
    expect(tools.querySelector('input[role="switch"]')).not.toBeNull();
    // Each action once on the card (principle 9).
    for (const label of ['Add a place here', 'Add an expense', 'Share this place']) expect(h.textContent!.split(label).length - 1).toBe(1);
  });

  it('a viewer gets no actions that change the trip, and a collaborator no expense', () => {
    const h = host();
    const viewer = { ...trip, role: 'viewer' } as unknown as ApiTrip;
    const extras = createTodayExtras({ controller: fakeQueue([]), sub: 'u1', now: NOW, wake: null });
    renderTodayNow(h, { trip: viewer, stop, now: NOW, appleMaps: false, extras })();
    expect([...h.querySelectorAll('button.cq-tool')].map((b) => b.textContent)).toEqual(['Share this place']);
    const editor = host();
    renderTodayNow(editor, { trip: { ...trip, role: 'editor' } as unknown as ApiTrip, stop, now: NOW, appleMaps: false, extras })();
    expect([...editor.querySelectorAll('button.cq-tool')].map((b) => b.textContent)).toEqual(['Add a place here', 'Edit note', 'Share this place']);
  });

  describe('Keep the screen on: Wake Lock and a touch-first device', () => {
    afterEach(() => { vi.unstubAllGlobals(); delete (navigator as unknown as { wakeLock?: unknown }).wakeLock; });
    const withDevice = (coarse: boolean, wakeLock: boolean): HTMLElement => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: coarse && q === '(pointer: coarse)', addEventListener: () => undefined, removeEventListener: () => undefined }));
      if (wakeLock) Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async () => ({ released: false, release: async () => undefined, addEventListener: () => undefined }) } });
      const h = host();
      const extras = createTodayExtras({ controller: fakeQueue([]), sub: 'u1', now: NOW });
      renderTodayNow(h, { trip, stop, now: NOW, appleMaps: false, extras })();
      return h;
    };
    it('a phone with the API gets the switch, with a one-line help linked to it', () => {
      const h = withDevice(true, true);
      const box = h.querySelector('input[role="switch"]')!;
      expect(box).not.toBeNull();
      expect(h.querySelector('.cq-switch-help')!.textContent).toBe('Stops the screen from turning off while you use the trip.');
      expect(box.getAttribute('aria-describedby')).toBe(h.querySelector('.cq-switch-help')!.id);
    });
    it('a desktop (fine pointer) never gets it, even with the API', () => {
      expect(withDevice(false, true).querySelector('input[role="switch"]')).toBeNull();
    });
    it('a touch device without the API does not get it either', () => {
      expect(withDevice(true, false).querySelector('input[role="switch"]')).toBeNull();
    });
  });

  it('Keep the screen on is offered only where the browser has the Wake Lock', () => {
    const h = host();
    const extras = createTodayExtras({ controller: fakeQueue([]), sub: 'u1', now: NOW, wake: null });
    renderTodayNow(h, { trip, stop, now: NOW, appleMaps: false, extras })();
    expect(h.querySelector('input[role="switch"]')).toBeNull();
  });

  it('a waiting place shows in today\'s list with "Waiting to send", and a waiting note replaces the old one', () => {
    const h = host();
    const entries = [
      entry({ kind: 'activity.create', name: 'Ichiran Ramen', target: { destId: '1', dayId: '2' } }),
      entry({ kind: 'activity.update', name: 'Fushimi Inari', target: { destId: '1', dayId: '2', actId: '9' }, payload: { notes: 'Early, bring cash' } }),
      entry({ kind: 'activity.create', name: 'Another day', target: { destId: '1', dayId: '99' } }),
      entry({ kind: 'activity.create', name: 'Refused', state: 'failed', target: { destId: '1', dayId: '2' } }),
    ];
    const extras = createTodayExtras({ controller: fakeQueue(entries), sub: 'u1', now: NOW, wake: null });
    renderTodayNow(h, { trip, stop, now: NOW, appleMaps: false, extras })();
    const waiting = [...h.querySelectorAll('.today-place.is-waiting')];
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.textContent).toBe('Ichiran RamenWaiting to send');
    expect(h.querySelector('.today-now-notes')!.textContent).toBe('Early, bring cash');
    expect(h.textContent).toContain('Waiting to send');
  });

  it('the overlay of another trip or a refused change is empty', () => {
    const draw = { trip, stop, dayKey: '2026-03-02', dayLabel: 'Mar 2', today: '2026-03-02', activities: [], next: null };
    expect(overlayFor(fakeQueue([entry({ tripId: '8' })]), draw).places).toEqual([]);
    expect(overlayFor(fakeQueue([entry({ state: 'failed' })]), draw).places).toEqual([]);
  });

  it('share copies the link when there is no share sheet, and says so', async () => {
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const h = host();
    const extras = createTodayExtras({ controller: fakeQueue([]), sub: 'u1', now: NOW, wake: null });
    renderTodayNow(h, { trip, stop, now: NOW, appleMaps: false, extras })();
    [...h.querySelectorAll<HTMLButtonElement>('button.cq-tool')].find((b) => b.textContent === 'Share this place')!.click();
    await tick();
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/www\.google\.com\/maps\/search\//));
  });

  it('uses the share sheet of the system when there is one', async () => {
    const share = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    const h = host();
    const extras = createTodayExtras({ controller: fakeQueue([]), sub: 'u1', now: NOW, wake: null });
    renderTodayNow(h, { trip, stop, now: NOW, appleMaps: false, extras })();
    [...h.querySelectorAll<HTMLButtonElement>('button.cq-tool')].find((b) => b.textContent === 'Share this place')!.click();
    await tick();
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ title: 'Share Fushimi Inari', text: 'Fushimi Inari', url: expect.stringContaining('google.com/maps') }));
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
  });

  it('opening a sheet reads no location and sends nothing', () => {
    const geo = { getCurrentPosition: vi.fn(), watchPosition: vi.fn() };
    Object.defineProperty(navigator, 'geolocation', { value: geo, configurable: true });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const h = host();
    const extras = createTodayExtras({ controller: fakeQueue([]), sub: 'u1', now: NOW, wake: null });
    renderTodayNow(h, { trip, stop, now: NOW, appleMaps: false, extras })();
    [...h.querySelectorAll<HTMLButtonElement>('button.cq-tool')].find((b) => b.textContent === 'Add a place here')!.click();
    expect(sheet()).not.toBeNull();
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();
    expect(geo.watchPosition).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
