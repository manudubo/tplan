// @vitest-environment node
// WP-11: the outbox and the engine that sends it. Memory port and a fake server; the real IndexedDB path is exercised in
// tests/e2e/mobile-change-queue.spec.ts. Every rule of modules/changeQueue/sync.ts is pinned here.
import { describe, it, expect, vi } from 'vitest';
import { createOutbox, isOutboxEntry, type Outbox, type OutboxEntry, type OutboxPort } from '@/modules/changeQueue/outbox';
import { BACKOFF_FIRST_MS, BACKOFF_MAX_MS, backoffMs, createSyncEngine, rowKey, type SendResult, type SyncDeps, type TheirRow } from '@/modules/changeQueue/sync';
import { SavedStoreError } from '@/modules/offlineTrip/store';

function memoryPort(): OutboxPort & { rows: Map<string, unknown>; afterRead: (() => void) | null } {
  const rows = new Map<string, unknown>();
  const port = {
    rows,
    /** Runs once, right after the next read: what happens to the database between a read and the write that follows it. */
    afterRead: null as (() => void) | null,
    async getAll() {
      const out = [...rows.values()].map((r) => structuredClone(r));
      const hook = port.afterRead;
      port.afterRead = null;
      hook?.();
      return out;
    },
    async put(entry: OutboxEntry, opts?: { onlyIfExists?: boolean }) {
      if (opts?.onlyIfExists && !rows.has(entry.id)) return false;
      rows.set(entry.id, structuredClone(entry));
      return true;
    },
    async remove(ids: string[]) { ids.forEach((id) => rows.delete(id)); },
  };
  return port;
}

type NewEntry = Parameters<Outbox['add']>[0];
let counter = 0;
const create = (over: Partial<NewEntry> = {}): NewEntry => ({
  id: `key-${String(++counter).padStart(6, '0')}`,
  sub: 'u1',
  tripId: '7',
  kind: 'activity.create',
  target: { destId: '1', dayId: '2' },
  payload: { name: `Place ${counter}` },
  ifMatch: null,
  base: null,
  name: `Place ${counter}`,
  createdAt: 1,
  attempts: 0,
  nextAttemptAt: 0,
  state: 'pending',
  error: null,
  theirs: null,
  ...over,
});
const update = (actId: string, notes: string, base: string | null, ifMatch: number | null = 3, over: Partial<NewEntry> = {}): NewEntry =>
  create({ kind: 'activity.update', target: { destId: '1', dayId: '2', actId }, payload: { notes }, base: { notes: base }, ifMatch, name: `Act ${actId}`, ...over });

/** A server with the idempotency behaviour of backend/src/routes/idempotency.ts and the version rule of preconditions.ts. */
function fakeServer() {
  const server = {
    online: true,
    sessionOk: true,
    /** Apply the request, then lose the answer (the phone sees a network failure). */
    loseAnswerFor: new Set<string>(),
    created: [] as Array<Record<string, unknown>>,
    seenKeys: new Set<string>(),
    /** activity id -> { version, notes } */
    rows: new Map<string, { version: number; notes: string | null }>(),
    sendLog: [] as string[],
    async send(entry: OutboxEntry): Promise<SendResult> {
      server.sendLog.push(entry.id);
      if (!server.online) return { kind: 'retry', status: 0, code: 'network' };
      if (!server.sessionOk) return { kind: 'auth' };
      if (entry.kind !== 'activity.update') {
        if (!server.seenKeys.has(entry.id)) {
          server.seenKeys.add(entry.id);
          server.created.push(entry.payload);
        }
      } else {
        const row = server.rows.get(entry.target.actId ?? '');
        if (!row) return { kind: 'failed', status: 404, code: 'not_found' };
        if (entry.ifMatch !== null && entry.ifMatch !== row.version) return { kind: 'conflict', status: 409, code: 'stale_trip' };
        row.version++;
        row.notes = entry.payload['notes'] as string | null;
      }
      if (server.loseAnswerFor.delete(entry.id)) return { kind: 'retry', status: 0, code: 'network' };
      return { kind: 'sent' };
    },
    async fetchRow(entry: OutboxEntry): Promise<TheirRow> {
      const row = server.rows.get(entry.target.actId ?? '');
      return row ? { version: row.version, fields: { notes: row.notes } } : 'gone';
    },
  };
  return server;
}

function setup(server = fakeServer(), over: Partial<SyncDeps> = {}) {
  const port = memoryPort();
  const outbox = createOutbox(port);
  let clock = 1_000_000;
  const scheduled: Array<{ ms: number; job: () => void }> = [];
  const deps: SyncDeps = {
    outbox,
    send: (e) => server.send(e),
    fetchRow: (e) => server.fetchRow(e),
    now: () => clock,
    isOnline: () => server.online,
    random: () => 0.5,
    schedule: (ms, job) => { const item = { ms, job }; scheduled.push(item); return () => { scheduled.splice(scheduled.indexOf(item), 1); }; },
    ...over,
  };
  const engine = createSyncEngine(deps);
  return { server, port, outbox, engine, scheduled, advance: (ms: number) => { clock += ms; }, clock: () => clock };
}

describe('the outbox', () => {
  it('keeps entries per account, oldest first, and reads nothing for another account', async () => {
    const { outbox } = setup();
    await outbox.add(create({ id: 'key-a-00001', sub: 'u1' }));
    await outbox.add(create({ id: 'key-b-00001', sub: 'u2' }));
    await outbox.add(create({ id: 'key-a-00002', sub: 'u1' }));
    expect((await outbox.list('u1')).map((e) => e.id)).toEqual(['key-a-00001', 'key-a-00002']);
    expect((await outbox.list('u2')).map((e) => e.id)).toEqual(['key-b-00001']);
    expect(await outbox.list('')).toEqual([]);
    expect(await outbox.count('u1')).toBe(2);
  });

  it('gives each entry a strictly increasing position, even in the same millisecond', async () => {
    const { outbox } = setup();
    const entries = await Promise.all(Array.from({ length: 20 }, () => outbox.add(create())));
    const seqs = entries.map((e) => e.seq);
    expect(new Set(seqs).size).toBe(20);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('reads a record of another shape as "not an entry", never as a crash', async () => {
    const { outbox, port } = setup();
    port.rows.set('x', { id: 'x' });
    port.rows.set('y', null);
    port.rows.set('z', { ...(await outbox.add(create({ id: 'key-ok-0001' }))), v: 9 });
    expect(await outbox.list('u1')).toHaveLength(1);
    expect(isOutboxEntry({})).toBe(false);
    expect(isOutboxEntry(null)).toBe(false);
  });

  it('writes one after the other: two updates of one entry never overwrite each other', async () => {
    const { outbox } = setup();
    const e = await outbox.add(create({ id: 'key-race-001' }));
    await Promise.all([
      outbox.update(e.id, (c) => ({ ...c, attempts: c.attempts + 1 })),
      outbox.update(e.id, (c) => ({ ...c, attempts: c.attempts + 1 })),
    ]);
    expect((await outbox.list('u1'))[0]!.attempts).toBe(2);
  });

  it('an update never brings back an entry the browser removed between its read and its write', async () => {
    const { outbox, port } = setup();
    const e = await outbox.add(create({ id: 'key-gone-001' }));
    port.afterRead = () => port.rows.clear(); // the database is deleted and a new, empty one takes its place
    expect(await outbox.update(e.id, (c) => ({ ...c, attempts: c.attempts + 1 }))).toBeNull();
    expect(port.rows.size).toBe(0);
    expect(await outbox.count('u1')).toBe(0);
  });

  it('a full or blocked storage rejects with a typed error and keeps what it had', async () => {
    const port = memoryPort();
    const outbox = createOutbox(port);
    await outbox.add(create({ id: 'key-keep-001' }));
    vi.spyOn(port, 'put').mockRejectedValueOnce(new SavedStoreError('quota', 'storage is full'));
    await expect(outbox.add(create())).rejects.toMatchObject({ kind: 'quota' });
    expect(await outbox.count('u1')).toBe(1);
    await expect(outbox.add(create())).resolves.toBeDefined(); // a failed write does not block the next
  });
});

describe('sending', () => {
  it('a retry that was in flight when the browser removed the database does not write the entry back', async () => {
    // The send fails: its answer is written onto the entry (attempts, backoff).
    const { outbox, port, engine } = setup(fakeServer(), { send: async () => ({ kind: 'retry', status: 0, code: 'network' }) });
    await outbox.add(create({ id: 'key-flight-01' }));
    await outbox.add(create({ id: 'key-flight-02' }));
    await engine.start('u1');
    expect(engine.snapshot().entries).toHaveLength(2);
    port.afterRead = () => port.rows.clear(); // the next read is the one of that write
    await engine.flush();
    expect(port.rows.size).toBe(0);
    expect(engine.snapshot().entries).toHaveLength(0);
  });

  it('sends oldest first and removes what was accepted', async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) await t.outbox.add(create({ id: `key-order-0${i}` }));
    await t.engine.start('u1');
    await t.engine.flush();
    expect(t.server.sendLog).toEqual(['key-order-00', 'key-order-01', 'key-order-02']);
    expect(await t.outbox.count('u1')).toBe(0);
    expect(t.engine.snapshot().lastSent).toBe(3);
  });

  it('sends only the signed-in account\'s entries', async () => {
    const t = setup();
    await t.outbox.add(create({ id: 'key-mine-001', sub: 'u1' }));
    await t.outbox.add(create({ id: 'key-theirs-01', sub: 'u2' }));
    await t.engine.start('u1');
    await t.engine.flush();
    expect(t.server.sendLog).toEqual(['key-mine-001']);
    expect(await t.outbox.count('u2')).toBe(1);
  });

  it('offline: nothing is tried, nothing is lost, and the state says so', async () => {
    const t = setup();
    t.server.online = false;
    await t.outbox.add(create());
    await t.engine.start('u1');
    await t.engine.flush();
    expect(t.server.sendLog).toEqual([]);
    expect(t.engine.snapshot().offline).toBe(true);
    expect(await t.outbox.count('u1')).toBe(1);
  });

  it('a network failure keeps the entry pending with a backoff, and the next trigger sends it', async () => {
    const t = setup();
    await t.outbox.add(create({ id: 'key-net-0001' }));
    await t.engine.start('u1');
    t.server.online = true;
    const real = t.server.send.bind(t.server);
    let first = true;
    const flaky = vi.spyOn(t.server, 'send').mockImplementation(async (e) => {
      if (first) { first = false; return { kind: 'retry', status: 0, code: 'network' }; }
      return real(e);
    });
    await t.engine.flush();
    const [stuck] = await t.outbox.list('u1');
    expect(stuck).toMatchObject({ state: 'pending', attempts: 1 });
    expect(stuck!.nextAttemptAt).toBe(t.clock() + backoffMs(1, 0.5));
    expect(t.scheduled).toHaveLength(1); // a timer for the retry
    // Too early: nothing is sent.
    await t.engine.flush();
    expect(flaky).toHaveBeenCalledTimes(1);
    // Due: sent. The Send now button forces it.
    t.advance(BACKOFF_FIRST_MS * 2);
    await t.engine.flush();
    expect(await t.outbox.count('u1')).toBe(0);
  });

  it('backoff doubles from 2 s to a ceiling of 5 min with 20% jitter', () => {
    expect(backoffMs(1, 0.5)).toBe(2000);
    expect(backoffMs(2, 0.5)).toBe(4000);
    expect(backoffMs(3, 0.5)).toBe(8000);
    expect(backoffMs(30, 0.5)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(1, 0)).toBe(1600);
    expect(backoffMs(1, 1)).toBe(2400);
  });

  it('a 5xx or 429 stops the run so the rest are not hammered, and honours Retry-After', async () => {
    const t = setup(undefined, { send: async () => ({ kind: 'retry', status: 429, code: 'rate_limited', afterMs: 30_000 }) });
    await t.outbox.add(create({ id: 'key-rl-00001' }));
    await t.outbox.add(create({ id: 'key-rl-00002' }));
    await t.engine.start('u1');
    await t.engine.flush();
    const entries = await t.outbox.list('u1');
    expect(entries[0]!.nextAttemptAt).toBe(t.clock() + 30_000);
    expect(entries[1]!.attempts).toBe(0);
  });

  it('a force run (Send now) ignores the backoff', async () => {
    const t = setup();
    await t.outbox.add(create({ id: 'key-force-001', nextAttemptAt: 9_999_999 }));
    await t.engine.start('u1');
    await t.engine.flush();
    expect(t.server.sendLog).toEqual([]);
    await t.engine.flush({ force: true });
    expect(t.server.sendLog).toEqual(['key-force-001']);
  });

  it('a lost answer sends the same key again and the server creates ONE row', async () => {
    const t = setup();
    const e = await t.outbox.add(create({ id: 'key-lost-0001' }));
    t.server.loseAnswerFor.add(e.id);
    await t.engine.start('u1');
    await t.engine.flush();
    expect(t.server.created).toHaveLength(1); // applied, answer lost
    expect(await t.outbox.count('u1')).toBe(1);
    t.advance(BACKOFF_MAX_MS);
    await t.engine.flush();
    expect(t.server.created).toHaveLength(1); // the repeat created nothing
    expect(await t.outbox.count('u1')).toBe(0);
    expect(new Set(t.server.sendLog).size).toBe(1); // the same key both times
  });

  it('two triggers during a run send once and ask for one more pass', async () => {
    const t = setup();
    await t.outbox.add(create({ id: 'key-twice-001' }));
    await t.engine.start('u1');
    await Promise.all([t.engine.flush(), t.engine.flush(), t.engine.flush()]);
    expect(t.server.sendLog).toEqual(['key-twice-001']);
  });

  it('a change queued while a run is going out is sent by that same run (the trigger is not lost)', async () => {
    const sent: string[] = [];
    let added = false;
    const holder: { t?: ReturnType<typeof setup> } = {};
    const t = setup(undefined, {
      send: async (e: OutboxEntry): Promise<SendResult> => {
        sent.push(e.id);
        if (!added) {
          added = true;
          await holder.t!.outbox.add(create({ id: 'key-mid-run-02' }));
          await holder.t!.engine.reload();
          void holder.t!.engine.flush(); // what enqueue() does
        }
        return { kind: 'sent' };
      },
    });
    holder.t = t;
    await t.outbox.add(create({ id: 'key-mid-run-01' }));
    await t.engine.start('u1');
    await t.engine.flush();
    expect(sent).toEqual(['key-mid-run-01', 'key-mid-run-02']);
    expect(await t.outbox.count('u1')).toBe(0);
  });

  it('another tab holds the lock: this one sends nothing', async () => {
    const t = setup(undefined, { exclusive: async () => false });
    await t.outbox.add(create());
    await t.engine.start('u1');
    await t.engine.flush();
    expect(t.server.sendLog).toEqual([]);
  });

  it('a 50-change queue goes out in order with every key sent once, even through failures', async () => {
    const t = setup();
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const e = await t.outbox.add(create({ id: `key-bulk-${String(i).padStart(3, '0')}` }));
      ids.push(e.id);
      if (i % 7 === 3) t.server.loseAnswerFor.add(e.id);
    }
    await t.engine.start('u1');
    expect(t.engine.snapshot().entries).toHaveLength(50);
    const started = performance.now();
    t.server.online = true;
    for (let pass = 0; pass < 20 && (await t.outbox.count('u1')) > 0; pass++) {
      await t.engine.flush({ force: true });
    }
    const ms = performance.now() - started;
    expect(await t.outbox.count('u1')).toBe(0);
    expect(t.server.created).toHaveLength(50);
    expect(new Set(t.server.created.map((p) => p['name'])).size).toBe(50); // 50 different places, none twice
    // Creation order = queue order for the entries that went out in the first pass.
    expect(t.server.sendLog.slice(0, 4)).toEqual(ids.slice(0, 4));
    expect(ms).toBeLessThan(2000);
  });
});

describe('a session that ends (401)', () => {
  it('keeps every entry untouched, says auth, and sends after the next sign-in', async () => {
    const t = setup();
    t.server.sessionOk = false;
    for (let i = 0; i < 3; i++) await t.outbox.add(create({ id: `key-auth-00${i}` }));
    await t.engine.start('u1');
    await t.engine.flush();
    const entries = await t.outbox.list('u1');
    expect(entries).toHaveLength(3);
    expect(entries.every((e) => e.state === 'pending' && e.attempts === 0 && e.error === null)).toBe(true);
    expect(t.engine.snapshot().auth).toBe(true);
    expect(t.scheduled).toHaveLength(0); // no timer hammers a rejected session
    // Signed in again (a page load starts the engine again).
    t.server.sessionOk = true;
    await t.engine.start('u1');
    await t.engine.flush();
    expect(await t.outbox.count('u1')).toBe(0);
    expect(t.engine.snapshot().auth).toBe(false);
  });
});

describe('conflicts', () => {
  it('already applied: the server has the person\'s value, so the entry is done and nothing is asked', async () => {
    const t = setup();
    t.server.rows.set('9', { version: 4, notes: 'my note' }); // the first send got through; only the answer was lost
    await t.outbox.add(update('9', 'my note', 'old', 3));
    await t.engine.start('u1');
    await t.engine.flush();
    expect(await t.outbox.count('u1')).toBe(0);
    expect(t.server.rows.get('9')).toEqual({ version: 4, notes: 'my note' });
  });

  it('somebody changed ANOTHER field: sent again on top of the new version, nothing of theirs overwritten', async () => {
    const t = setup();
    t.server.rows.set('9', { version: 5, notes: 'old' }); // base = 'old': the notes are as the person saw them
    await t.outbox.add(update('9', 'mine', 'old', 3));
    await t.engine.start('u1');
    await t.engine.flush();
    expect(t.server.rows.get('9')).toEqual({ version: 6, notes: 'mine' });
    expect(await t.outbox.count('u1')).toBe(0);
  });

  it('somebody changed the SAME field: nothing is sent, the entry waits as a conflict with their version', async () => {
    const t = setup();
    t.server.rows.set('9', { version: 5, notes: 'theirs' });
    await t.outbox.add(update('9', 'mine', 'old', 3));
    await t.engine.start('u1');
    await t.engine.flush();
    const [entry] = await t.outbox.list('u1');
    expect(entry).toMatchObject({ state: 'conflict', theirs: { version: 5, fields: { notes: 'theirs' } } });
    expect(t.server.rows.get('9')).toEqual({ version: 5, notes: 'theirs' }); // never overwritten
  });

  it('"keep mine" sends on top of their version, only because the person chose it', async () => {
    const t = setup();
    t.server.rows.set('9', { version: 5, notes: 'theirs' });
    const e = await t.outbox.add(update('9', 'mine', 'old', 3));
    await t.engine.start('u1');
    await t.engine.flush();
    await t.engine.resolve(e.id, 'mine');
    expect(t.server.rows.get('9')).toEqual({ version: 6, notes: 'mine' });
    expect(await t.outbox.count('u1')).toBe(0);
  });

  it('"keep theirs" drops the person\'s change and sends nothing', async () => {
    const t = setup();
    t.server.rows.set('9', { version: 5, notes: 'theirs' });
    const e = await t.outbox.add(update('9', 'mine', 'old', 3));
    await t.engine.start('u1');
    await t.engine.flush();
    const sends = t.server.sendLog.length;
    await t.engine.resolve(e.id, 'theirs');
    expect(await t.outbox.count('u1')).toBe(0);
    expect(t.server.sendLog.length).toBe(sends);
    expect(t.server.rows.get('9')).toEqual({ version: 5, notes: 'theirs' });
  });

  it('"keep both" sends their notes with the person\'s underneath', async () => {
    const t = setup();
    t.server.rows.set('9', { version: 5, notes: 'Meet at 10' });
    const e = await t.outbox.add(update('9', 'Bring cash', 'old', 3));
    await t.engine.start('u1');
    await t.engine.flush();
    await t.engine.resolve(e.id, 'both');
    expect(t.server.rows.get('9')!.notes).toBe('Meet at 10\n\nBring cash');
  });

  it('the place was deleted: the entry is kept as "not sent", never dropped', async () => {
    const t = setup();
    await t.outbox.add(update('404', 'mine', 'old', 3));
    await t.engine.start('u1');
    await t.engine.flush();
    expect((await t.outbox.list('u1'))[0]).toMatchObject({ state: 'failed', error: { status: 404 } });
  });

  it('a stuck entry holds back later entries on the SAME row, not on other rows, and not creates', async () => {
    const t = setup();
    t.server.rows.set('9', { version: 5, notes: 'theirs' });
    t.server.rows.set('10', { version: 1, notes: 'x' });
    await t.outbox.add(update('9', 'mine', 'old', 3, { id: 'key-stuck-001' }));
    await t.outbox.add(update('9', 'mine again', 'mine', 3, { id: 'key-stuck-002' }));
    await t.outbox.add(update('10', 'other row', 'x', 1, { id: 'key-stuck-003' }));
    await t.outbox.add(create({ id: 'key-stuck-004' }));
    await t.engine.start('u1');
    await t.engine.flush();
    expect(t.server.sendLog).toEqual(['key-stuck-001', 'key-stuck-003', 'key-stuck-004']);
    expect((await t.outbox.list('u1')).map((e) => `${e.id}:${e.state}`)).toEqual(['key-stuck-001:conflict', 'key-stuck-002:pending']);
  });

  it('the server cannot be asked: the entry waits and is retried, not turned into a conflict', async () => {
    const t = setup(undefined, { fetchRow: async () => null });
    t.server.rows.set('9', { version: 5, notes: 'theirs' });
    await t.outbox.add(update('9', 'mine', 'old', 3));
    await t.engine.start('u1');
    await t.engine.flush();
    expect((await t.outbox.list('u1'))[0]).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('rowKey names the row of an update only', () => {
    expect(rowKey({ ...(update('9', 'a', 'b') as unknown as OutboxEntry) })).toBe('7/a/9');
    expect(rowKey(create() as unknown as OutboxEntry)).toBeNull();
  });
});

describe('refusals and the person\'s choices', () => {
  it('a refusal (422) makes the entry "failed" with its reason and does not stop the others', async () => {
    const t = setup(undefined, {});
    const real = t.server.send.bind(t.server);
    vi.spyOn(t.server, 'send').mockImplementation(async (e) => (e.id === 'key-bad-00001' ? { kind: 'failed', status: 422, code: 'validation_error' } : real(e)));
    await t.outbox.add(create({ id: 'key-bad-00001' }));
    await t.outbox.add(create({ id: 'key-good-0001' }));
    await t.engine.start('u1');
    await t.engine.flush();
    expect((await t.outbox.list('u1')).map((e) => `${e.id}:${e.state}`)).toEqual(['key-bad-00001:failed']);
    expect(t.server.created).toHaveLength(1);
  });

  it('retry puts a failed entry back to pending and sends it; discard removes it', async () => {
    const t = setup();
    const e = await t.outbox.add(create({ id: 'key-retry-001', state: 'failed', error: { status: 422, code: 'x', at: 1 } }));
    await t.engine.start('u1');
    await t.engine.retry(e.id);
    expect(await t.outbox.count('u1')).toBe(0);
    const d = await t.outbox.add(create({ id: 'key-drop-0001' }));
    await t.engine.reload();
    await t.engine.discard(d.id);
    expect(await t.outbox.count('u1')).toBe(0);
  });

  it('a storage that fails to read is reported, not hidden', async () => {
    const t = setup();
    vi.spyOn(t.port, 'getAll').mockRejectedValue(new SavedStoreError('unavailable', 'blocked'));
    await t.engine.start('u1');
    expect(t.engine.snapshot().storage).toBe('failed');
  });

  it('subscribers hear every change and can stop listening', async () => {
    const t = setup();
    const heard: number[] = [];
    const stop = t.engine.subscribe((s) => heard.push(s.entries.length));
    await t.outbox.add(create());
    await t.engine.start('u1');
    stop();
    const count = heard.length;
    await t.engine.reload();
    expect(heard.length).toBe(count);
    expect(heard).toContain(1);
  });
});
