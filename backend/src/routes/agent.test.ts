// The planner agent's API (item 15): off by default, then auth, access, key handling, the audit row, retention and
// accepting a proposal through the normal writes. Real routes and Postgres; the model provider is a mocked fetch.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import app from '../index';
import { closeDbPools } from '../db';
import { call, snapshotDb } from '../test-utils/app';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertTrip, insertUser, resetDb, testDb, testEnv, testPool } from '../test-utils/db';
import { AGENT_DAILY_RUN_LIMIT, AGENT_RECORD_RETENTION_DAYS, pruneAgentRecords } from '../agent/records';
import { TRIP_QUOTAS } from '../db/queries/trip-quotas';
import { __setLogSinkForTests, setMinLogLevel } from '../observability/logger';
import { __setAgentRunTimeoutForTests } from './agent';

const KEY = 'AIzaFAKE-route-test-key-0123456789';
const ON = testEnv({ AI_AGENT_ENABLED: 'true' });
const ON_V2 = testEnv({ AI_AGENT_ENABLED: 'true', API_STATUS_V2: 'true' });
const REQUEST_TEXT = 'Mové el templo al segundo día y sumá un mercado';

beforeEach(resetDb);
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function person(sub: string) {
  return insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name: sub, email_verified_at: new Date() });
}

async function collaborator(tripId: number, userId: number, role: 'editor' | 'viewer', invitedBy: number, status = 'accepted') {
  await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $4 = 'accepted' THEN now() END, CASE WHEN $4 = 'pending' THEN now() + interval '14 days' END)`,
    [tripId, userId, role, status, invitedBy],
  );
}

async function world() {
  const owner = await person('owner');
  const editor = await person('editor');
  const viewer = await person('viewer');
  const pending = await person('pending');
  await person('stranger');
  const trip = await insertTrip(owner.id, { name: 'Kansai' });
  const dest = await insertDestination(trip.id, { city_name: 'Kyoto' });
  const day1 = await insertDay(dest.id, { date: '2026-03-01' });
  const day2 = await insertDay(dest.id, { date: '2026-03-02' });
  const temple = await insertActivity(day1.id, { name: 'Fushimi Inari', order_index: 0 });
  const garden = await insertActivity(day1.id, { name: 'Tofuku-ji', order_index: 1 });
  await collaborator(trip.id, editor.id, 'editor', owner.id);
  await collaborator(trip.id, viewer.id, 'viewer', owner.id);
  await collaborator(trip.id, pending.id, 'editor', owner.id, 'pending');
  return { owner, editor, viewer, trip, dest, day1, day2, temple, garden };
}
type World = Awaited<ReturnType<typeof world>>;

/** The ops a hijack-free model would propose for the world: move the temple, add a market, rename the garden. */
function ops(w: World) {
  return [
    { op: 'move_place', placeId: w.temple.id, targetDayId: w.day2.id, ifMatch: w.temple.version },
    { op: 'add_place', dayId: w.day2.id, name: 'Nishiki Market', time: '12:00', notes: null, index: 0 },
    { op: 'update_place', placeId: w.garden.id, ifMatch: w.garden.version, patch: { notes: 'Ir temprano' } },
  ];
}

const gemini = (parts: unknown[]) =>
  new Response(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts } }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

/** A Gemini that reads day 1, proposes `proposed`, and answers. Keeps every request it got. */
function stubGemini(w: World, proposed: unknown[] = ops(w)) {
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  const answers = [
    () => gemini([{ functionCall: { name: 'list_places', args: { dayId: w.day1.id } } }]),
    () => gemini([{ functionCall: { name: 'propose_changes', args: { rationale: 'Equilibrar los dias', ops: proposed } } }]),
    () => gemini([{ text: 'Propuse tres cambios.' }]),
  ];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), headers: { ...(init.headers as Record<string, string>) }, body: String(init.body) });
    return answers[Math.min(sent.length - 1, answers.length - 1)]!();
  });
  vi.stubGlobal('fetch', fetchMock);
  return { sent, fetchMock };
}

function runAs(sub: string, w: World, opts: { env?: typeof ON; key?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.key !== null) headers['X-AI-Key'] = opts.key ?? KEY;
  return call('POST', `/api/agent/trips/${w.trip.id}/runs`, {
    sub,
    env: opts.env ?? ON,
    headers,
    body: opts.body ?? { provider: 'gemini', request: REQUEST_TEXT },
  });
}

async function proposalOf(res: { body: Record<string, unknown> }): Promise<number> {
  const data = res.body['data'] as { proposal: { id: number } | null };
  expect(data.proposal).not.toBeNull();
  return data.proposal!.id;
}

const placeRows = async (tripId: number) =>
  (
    await testPool().query(
      `SELECT a.id, a.day_id, a.name, a.notes, a.version FROM activities a JOIN days d ON d.id = a.day_id
         JOIN destinations de ON de.id = d.destination_id WHERE de.trip_id = $1 ORDER BY a.id`,
      [tripId],
    )
  ).rows;

describe('off by default (AI_AGENT_ENABLED unset)', () => {
  it('every agent path answers the plain 404 of a route that does not exist, signed in or not, and calls nothing', async () => {
    const w = await world();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const missing = await call('GET', '/api/no-such-route', { sub: 'owner' });
    const before = await snapshotDb();
    for (const sub of ['owner', undefined]) {
      for (const [method, path] of [
        ['POST', `/api/agent/trips/${w.trip.id}/runs`],
        ['GET', '/api/agent/runs/1'],
        ['POST', '/api/agent/proposals/1/accept'],
      ] as const) {
        const res = await call(method, path, { sub, headers: { 'X-AI-Key': KEY }, body: method === 'POST' ? { provider: 'gemini', request: 'x' } : undefined });
        expect(res.status).toBe(404);
        expect(res.body).toEqual(missing.body);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await snapshotDb()).toBe(before);
    expect((await testPool().query('SELECT count(*)::int AS n FROM agent_runs')).rows[0].n).toBe(0);
  });

  it('the status probe is the same 404 while off, so the editor shows no entry point', async () => {
    const missing = await call('GET', '/api/no-such-route', { sub: 'owner' });
    const off = await call('GET', '/api/agent/status', { sub: 'owner' });
    expect(off.status).toBe(404);
    expect(off.body).toEqual(missing.body);
  });

  it('"false", "0" or anything else is off too', async () => {
    for (const v of ['false', '0', 'yes', '']) {
      const res = await call('GET', '/api/agent/runs/1', { sub: 'owner', env: testEnv({ AI_AGENT_ENABLED: v }) });
      expect(res.status).toBe(404);
    }
  });

  it('CORS allows the key header only while the agent is on', async () => {
    const preflight = (env: typeof ON) =>
      app.request('/api/agent/runs/1', { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' } }, env);
    expect((await preflight(testEnv())).headers.get('Access-Control-Allow-Headers')).toBe('Content-Type,Authorization,If-Match,Idempotency-Key');
    expect((await preflight(ON)).headers.get('Access-Control-Allow-Headers')).toBe('Content-Type,Authorization,If-Match,Idempotency-Key,X-AI-Key');
  });
});

describe('POST /api/agent/trips/:tripId/runs', () => {
  it('401 without a token, before anything else', async () => {
    const w = await world();
    const res = await call('POST', `/api/agent/trips/${w.trip.id}/runs`, { env: ON, headers: { 'X-AI-Key': KEY }, body: { provider: 'gemini', request: 'x' } });
    expect(res.status).toBe(401);
  });

  it('needs the key header, a known provider, a short request and a model id that is not the key', async () => {
    const w = await world();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect((await runAs('owner', w, { key: null })).body).toMatchObject({ code: 'ai_key_required' });
    expect((await runAs('owner', w, { key: 'short' })).status).toBe(400);
    expect((await runAs('owner', w, { key: 'has a space in it' })).status).toBe(400);
    expect((await runAs('owner', w, { body: { provider: 'anthropic', request: 'x' } })).status).toBe(422);
    expect((await runAs('owner', w, { body: { provider: 'gemini', request: 'x'.repeat(1_501) } })).status).toBe(422);
    expect((await runAs('owner', w, { body: { provider: 'gemini', request: 'x', model: '../../secret' } })).status).toBe(422);
    expect((await runAs('owner', w, { body: { provider: 'gemini', request: 'x', extra: 1 } })).status).toBe(422);
    const keyAsModel = await runAs('owner', w, { body: { provider: 'gemini', request: 'x', model: KEY } });
    expect(keyAsModel.body).toMatchObject({ code: 'ai_key_in_model' });
    expect(JSON.stringify(keyAsModel.body)).not.toContain(KEY);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a pending invitee or a stranger gets the 404 of a missing trip, and the model is never called', async () => {
    const w = await world();
    const { fetchMock } = stubGemini(w);
    for (const sub of ['pending', 'stranger']) {
      const res = await runAs(sub, w);
      const missing = await call('POST', '/api/agent/trips/999999/runs', { sub, env: ON, headers: { 'X-AI-Key': KEY }, body: { provider: 'gemini', request: REQUEST_TEXT } });
      expect(res.status).toBe(404);
      expect(res.body).toEqual(missing.body);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs with read access (owner, editor, viewer), keeps the proposal and an audit row with no key and no text', async () => {
    const w = await world();
    const before = await placeRows(w.trip.id);
    const { sent } = stubGemini(w);
    const res = await runAs('viewer', w);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const data = res.body['data'] as { run: Record<string, unknown>; proposal: Record<string, unknown> };
    expect(data.run).toMatchObject({ status: 'done', steps: 3, final: 'Propuse tres cambios.', provider: 'gemini', model: 'gemini-3.6-flash' });
    expect(data.proposal).toMatchObject({ status: 'pending', trip_id: w.trip.id, ops: ops(w) });
    expect(res.headers.get('Location')).toBe(`/api/agent/runs/${data.run['id']}`);
    // Running wrote nothing to the trip.
    expect(await placeRows(w.trip.id)).toEqual(before);

    // The key went only in the provider's header, to the provider's origin.
    expect(sent).toHaveLength(3);
    for (const s of sent) {
      expect(s.url.startsWith('https://generativelanguage.googleapis.com/')).toBe(true);
      expect(s.headers['x-goog-api-key']).toBe(KEY);
      expect(s.url + s.body).not.toContain(KEY);
    }

    const { rows } = await testPool().query('SELECT * FROM agent_runs');
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({ provider: 'gemini', model: 'gemini-3.6-flash', status: 'done', steps: 3, model_requests: 3, input_tokens: 300, output_tokens: 60, op_count: 3, trip_id: w.trip.id });
    expect(row.request_chars).toBe(REQUEST_TEXT.length);
    expect(row.tool_calls).toEqual([
      { step: 1, name: 'list_places', kind: 'read', outcome: 'ok', args: { dayId: w.day1.id } },
      { step: 2, name: 'propose_changes', kind: 'propose', outcome: 'ok', args: { rationaleChars: 'Equilibrar los dias'.length, opsCount: 3, ops: ['move_place', 'add_place', 'update_place'] } },
    ]);
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain(REQUEST_TEXT);
    expect(stored).not.toContain('Propuse');
  });

  it('a provider that refuses the key: 502 with the reason, an audit row, and never the key', async () => {
    const w = await world();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 400, message: `API key not valid: ${KEY}`, details: [{ reason: 'API_KEY_INVALID' }] } }), { status: 400 })),
    );
    const res = await runAs('owner', w);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'ai_provider_error', reason: 'auth' });
    expect(JSON.stringify(res.body)).not.toContain(KEY);
    const { rows } = await testPool().query('SELECT status, error_kind, proposal_id FROM agent_runs');
    expect(rows).toEqual([{ status: 'provider_error', error_kind: 'auth', proposal_id: null }]);
  });

  it('a provider that does not answer before the run deadline: 504', async () => {
    const w = await world();
    const restore = __setAgentRunTimeoutForTests(50);
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn((_u: string, init: RequestInit) => new Promise((_r, reject) => init.signal?.addEventListener('abort', () => reject(new Error(`aborted ${KEY}`))))),
      );
      const res = await runAs('owner', w);
      expect(res.status).toBe(504);
      expect(res.body).toMatchObject({ code: 'ai_provider_timeout', reason: 'timeout' });
      expect(JSON.stringify(res.body)).not.toContain(KEY);
    } finally {
      restore();
    }
  });

  it('the key and the request text never reach a log line', async () => {
    const w = await world();
    stubGemini(w);
    const lines: string[] = [];
    setMinLogLevel('debug');
    const restore = __setLogSinkForTests((_level, line) => lines.push(line));
    try {
      expect((await runAs('owner', w)).status).toBe(201);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: KEY } }), { status: 500 })));
      expect((await runAs('owner', w)).status).toBe(502);
    } finally {
      restore();
      setMinLogLevel('warn');
    }
    const all = lines.join('\n');
    expect(all).toContain('agent.run');
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(REQUEST_TEXT);
  });

  it(`a person who started ${AGENT_DAILY_RUN_LIMIT} runs in 24 hours gets 429 agent_daily_limit, before the model is called`, async () => {
    const w = await world();
    await testPool().query(
      `INSERT INTO agent_runs (user_id, trip_id, provider, model, status, steps, request_chars, context_chars)
       SELECT $1, $2, 'gemini', 'm', 'done', 1, 1, 1 FROM generate_series(1, ${AGENT_DAILY_RUN_LIMIT})`,
      [w.owner.id, w.trip.id],
    );
    const { fetchMock } = stubGemini(w);
    const res = await runAs('owner', w);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ code: 'agent_daily_limit' });
    expect(res.headers.get('Retry-After')).toBe('3600');
    expect(fetchMock).not.toHaveBeenCalled();
    // Another person is not affected.
    expect((await runAs('editor', w)).status).toBe(201);
  });
});

describe('daily run limit under parallel requests', () => {
  it(`parallel runs one short of ${AGENT_DAILY_RUN_LIMIT} let exactly one through; the others get 429 before the model`, async () => {
    const w = await world();
    await testPool().query(
      `INSERT INTO agent_runs (user_id, trip_id, provider, model, status, steps, request_chars, context_chars)
       SELECT $1, $2, 'gemini', 'm', 'done', 1, 1, 1 FROM generate_series(1, ${AGENT_DAILY_RUN_LIMIT - 1})`,
      [w.owner.id, w.trip.id],
    );
    // Every model call answers with a final text after a pause, so each run that gets through makes exactly one call
    // and is still running while the other requests count the day's runs (the window the reservation closes).
    const fetchMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return gemini([{ text: 'Nada que cambiar.' }]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const results = await Promise.all(Array.from({ length: 6 }, () => runAs('owner', w)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 429, 429, 429, 429, 429]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { rows } = await testPool().query('SELECT status, count(*)::int AS n FROM agent_runs WHERE user_id = $1 GROUP BY status', [w.owner.id]);
    expect(rows).toEqual([{ status: 'done', n: AGENT_DAILY_RUN_LIMIT }]);
  });

  it('the row reserved before the run is rewritten with its outcome (one row per run)', async () => {
    const w = await world();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('boom'); }));
    // A network failure is a finished run (provider_error / network): the reserved row is rewritten with it.
    const res = await runAs('owner', w);
    expect(res.status).toBe(502);
    const { rows } = await testPool().query('SELECT status, error_kind FROM agent_runs WHERE user_id = $1', [w.owner.id]);
    expect(rows).toEqual([{ status: 'provider_error', error_kind: 'network' }]);
  });
});

describe('GET /api/agent/status', () => {
  it('on: 200 with the providers and the request limit, for a signed-in person; 401 without a token; calls nothing', async () => {
    await person('owner');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await call('GET', '/api/agent/status', { sub: 'owner', env: ON });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { available: true, providers: ['gemini', 'openai', 'openrouter'], max_request_chars: 1_500 } });
    expect((await call('GET', '/api/agent/status', { env: ON })).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('GET /api/agent/runs/:runId', () => {
  it('the person who ran it sees the run and its proposal; anyone else gets 404', async () => {
    const w = await world();
    stubGemini(w);
    const run = await runAs('editor', w);
    const runId = (run.body['data'] as { run: { id: number } }).run.id;
    const mine = await call('GET', `/api/agent/runs/${runId}`, { sub: 'editor', env: ON });
    expect(mine.status).toBe(200);
    expect(mine.body['data']).toMatchObject({ run: { id: runId, status: 'done' }, proposal: { status: 'pending', ops: ops(w) } });
    for (const sub of ['owner', 'viewer', 'stranger']) expect((await call('GET', `/api/agent/runs/${runId}`, { sub, env: ON })).status).toBe(404);
  });
});

describe('POST /api/agent/proposals/:proposalId/accept', () => {
  async function proposed(sub: string, w: World, proposedOps?: unknown[]) {
    stubGemini(w, proposedOps);
    const res = await runAs(sub, w);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return proposalOf(res);
  }

  it('the editor who ran it applies every change through the normal writes; a second accept is 409', async () => {
    const w = await world();
    const id = await proposed('editor', w);
    const res = await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'editor', env: ON });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body['data'] as { applied: unknown[] }).applied).toHaveLength(3);

    const places = await placeRows(w.trip.id);
    const byName = Object.fromEntries(places.map((p) => [p.name, p]));
    expect(byName['Fushimi Inari']!.day_id).toBe(w.day2.id);
    expect(byName['Nishiki Market']!.day_id).toBe(w.day2.id);
    expect(byName['Tofuku-ji']).toMatchObject({ notes: 'Ir temprano', version: w.garden.version + 1 });
    // The new place is first on day 2 (index 0); "Added by" is the person who accepted.
    const day2 = (await testPool().query('SELECT name FROM activities WHERE day_id = $1 ORDER BY order_index, id', [w.day2.id])).rows.map((r) => r.name);
    expect(day2).toEqual(['Nishiki Market', 'Fushimi Inari']);
    const author = await testPool().query('SELECT user_id FROM activity_authors WHERE activity_id = $1', [byName['Nishiki Market']!.id]);
    expect(author.rows[0].user_id).toBe(w.editor.id);
    expect((await testPool().query('SELECT status, decided_at IS NOT NULL AS decided FROM agent_proposals')).rows).toEqual([{ status: 'accepted', decided: true }]);

    const again = await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'editor', env: ON });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'proposal_not_pending', proposal_status: 'accepted' });
  });

  it('only the person who ran it: the trip owner, another editor or a stranger gets 404, and nothing is written', async () => {
    const w = await world();
    const id = await proposed('editor', w);
    const before = await snapshotDb();
    for (const sub of ['owner', 'viewer', 'stranger']) {
      const res = await call('POST', `/api/agent/proposals/${id}/accept`, { sub, env: ON });
      expect(res.status).toBe(404);
    }
    expect(await snapshotDb()).toBe(before);
  });

  it('a viewer may run the agent but not accept: 403 insufficient_role, nothing written', async () => {
    const w = await world();
    const id = await proposed('viewer', w);
    const before = await snapshotDb();
    const res = await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'viewer', env: ON });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'insufficient_role', role: 'viewer' });
    expect(await snapshotDb()).toBe(before);
  });

  it('write access is checked at accept time: an editor made viewer after the run cannot apply it', async () => {
    const w = await world();
    const id = await proposed('editor', w);
    await testPool().query(`UPDATE trip_collaborators SET role = 'viewer' WHERE user_id = $1`, [w.editor.id]);
    const before = await snapshotDb();
    expect((await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'editor', env: ON })).status).toBe(403);
    expect(await snapshotDb()).toBe(before);
  });

  it.each([
    ['409 with the flag off', ON, 409],
    ['412 under API_STATUS_V2', ON_V2, 412],
  ])('a place changed since the run: stale_trip, %s; nothing applied, not even the ops before it, and the proposal is closed', async (_n, env, status) => {
    const w = await world();
    const id = await proposed('owner', w);
    // Somebody renames the garden after the run (its version moves): the third op is stale.
    await testPool().query(`UPDATE activities SET name = 'Tofukuji', version = version + 1 WHERE id = $1`, [w.garden.id]);
    const before = await snapshotDb();
    const res = await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'owner', env });
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ code: 'stale_trip', op_index: 2, reason: 'version' });
    expect(await snapshotDb()).toBe(before);
    expect((await testPool().query('SELECT status FROM agent_proposals')).rows).toEqual([{ status: 'stale' }]);
    expect((await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'owner', env })).body).toMatchObject({ code: 'proposal_not_pending', proposal_status: 'stale' });
  });

  it("a proposal never reaches another trip of the same person: a day or a place of it is refused at accept and nothing is written", async () => {
    // The run already refuses ids outside the trip; this checks the second guard, at accept time (agent/accept.ts
    // dayInTrip and dayOfPlace), by rewriting a stored proposal so that it names the owner's other trip.
    const w = await world();
    const other = await insertTrip(w.owner.id, { name: 'Tohoku' });
    const otherDest = await insertDestination(other.id, { city_name: 'Sendai' });
    const otherDay = await insertDay(otherDest.id, { date: '2026-04-01' });
    const otherPlace = await insertActivity(otherDay.id, { name: 'Zuihoden', order_index: 0 });
    const cases = [
      [{ op: 'add_place', dayId: otherDay.id, name: 'Intruder', time: null, notes: null, index: 0 }, 'missing_day'],
      [{ op: 'move_place', placeId: otherPlace.id, targetDayId: w.day2.id, ifMatch: otherPlace.version }, 'missing_place'],
      [{ op: 'move_place', placeId: w.temple.id, targetDayId: otherDay.id, ifMatch: w.temple.version }, 'missing_day'],
      [{ op: 'update_place', placeId: otherPlace.id, ifMatch: otherPlace.version, patch: { notes: 'x' } }, 'missing_place'],
      [{ op: 'remove_place', placeId: otherPlace.id, ifMatch: otherPlace.version }, 'missing_place'],
    ] as const;
    for (const [op, reason] of cases) {
      const id = await proposed('owner', w);
      await testPool().query(`UPDATE agent_proposals SET change_set = jsonb_set(jsonb_set(change_set, '{ops}', $1::jsonb), '{rationales}', '["x"]'::jsonb), op_count = 1 WHERE id = $2`, [JSON.stringify([op]), id]);
      const res = await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'owner', env: ON });
      expect(res.status, `${op.op}: ${JSON.stringify(res.body)}`).toBe(409);
      expect(res.body).toMatchObject({ code: 'stale_trip', op_index: 0, reason });
      expect((await placeRows(other.id)).map((p) => [p.id, p.day_id, p.name, p.notes])).toEqual([[otherPlace.id, otherDay.id, 'Zuihoden', null]]);
      expect((await placeRows(w.trip.id)).map((p) => p.day_id)).toEqual([w.day1.id, w.day1.id]);
    }
  });

  it('a place deleted since the run is stale too', async () => {
    const w = await world();
    const id = await proposed('owner', w, [{ op: 'remove_place', placeId: w.garden.id, ifMatch: w.garden.version }]);
    await testPool().query('DELETE FROM activities WHERE id = $1', [w.garden.id]);
    const res = await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'owner', env: ON });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'stale_trip', op_index: 0, reason: 'missing_place' });
  });

  it('the trip quota holds: a new place past it is 422 trip_quota_exceeded, nothing applied, the proposal stays pending', async () => {
    const w = await world();
    const id = await proposed('owner', w);
    await testPool().query(
      `INSERT INTO activities (day_id, name, order_index) SELECT $1, 'filler', g FROM generate_series(10, ${TRIP_QUOTAS.activities + 7}) g`,
      [w.day1.id],
    );
    const before = await snapshotDb();
    const res = await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'owner', env: ON });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'trip_quota_exceeded', resource: 'activities' });
    expect(await snapshotDb()).toBe(before);
    expect((await testPool().query('SELECT status FROM agent_proposals')).rows).toEqual([{ status: 'pending' }]);
  });

  it('an expired proposal is 409 proposal_expired', async () => {
    const w = await world();
    const id = await proposed('owner', w);
    await testPool().query(`UPDATE agent_proposals SET expires_at = now() - interval '1 minute'`);
    const res = await call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'owner', env: ON });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'proposal_expired' });
  });

  it('two accepts at once apply the proposal once', async () => {
    const w = await world();
    const id = await proposed('owner', w);
    const both = await Promise.all([1, 2].map(() => call('POST', `/api/agent/proposals/${id}/accept`, { sub: 'owner', env: ON })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await testPool().query(`SELECT count(*)::int AS n FROM activities WHERE name = 'Nishiki Market'`)).rows[0].n).toBe(1);
  });
});

describe('retention', () => {
  it(`deletes runs and proposals older than ${AGENT_RECORD_RETENTION_DAYS} days and keeps the rest; the trip's places stay`, async () => {
    const w = await world();
    stubGemini(w);
    await runAs('owner', w);
    stubGemini(w);
    await runAs('owner', w);
    await testPool().query(`UPDATE agent_runs SET created_at = now() - interval '31 days' WHERE id = (SELECT min(id) FROM agent_runs)`);
    await testPool().query(`UPDATE agent_proposals SET created_at = now() - interval '31 days' WHERE id = (SELECT min(id) FROM agent_proposals)`);
    expect(await pruneAgentRecords(testDb())).toEqual({ runs: 1, proposals: 1 });
    expect((await testPool().query('SELECT count(*)::int AS n FROM agent_runs')).rows[0].n).toBe(1);
    expect((await testPool().query('SELECT count(*)::int AS n FROM agent_proposals')).rows[0].n).toBe(1);
    expect(await pruneAgentRecords(testDb())).toEqual({ runs: 0, proposals: 0 });
    // Thirty days from now, the rest goes too.
    expect(await pruneAgentRecords(testDb(), new Date(Date.now() + 31 * 86_400_000))).toEqual({ runs: 1, proposals: 1 });
    expect((await placeRows(w.trip.id)).length).toBe(2);
  });

  it('every new run prunes old rows', async () => {
    const w = await world();
    await testPool().query(
      `INSERT INTO agent_runs (user_id, trip_id, provider, model, status, steps, request_chars, context_chars, created_at)
       VALUES ($1, $2, 'gemini', 'm', 'done', 1, 1, 1, now() - interval '40 days')`,
      [w.owner.id, w.trip.id],
    );
    stubGemini(w);
    await runAs('owner', w);
    expect((await testPool().query(`SELECT count(*)::int AS n FROM agent_runs WHERE created_at < now() - interval '30 days'`)).rows[0].n).toBe(0);
  });

  it("deleting the trip removes its proposals and unlinks its runs (the counters stay until they age out)", async () => {
    const w = await world();
    stubGemini(w);
    await runAs('owner', w);
    await testPool().query('DELETE FROM trips WHERE id = $1', [w.trip.id]);
    expect((await testPool().query('SELECT count(*)::int AS n FROM agent_proposals')).rows[0].n).toBe(0);
    expect((await testPool().query('SELECT trip_id, proposal_id FROM agent_runs')).rows).toEqual([{ trip_id: null, proposal_id: null }]);
  });
});

describe('ficha 05: the agent acts with an exchanged token (AGENT_TOKEN_EXCHANGE)', () => {
  const SECRET = 'runtime-secret-0123456789-abcdef';
  const SUBJECT = 'subject.token.SIGNATURE-never-logged';
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const exchanged = (sub: string, scope = 'tplan:read') => {
    const t = Math.floor(Date.now() / 1000);
    const claims = { iss: 'http://localhost:8080/realms/japan-trip', sub, azp: 'tplan-agent-runtime', aud: 'japan-trip-api', scope, iat: t, exp: t + 300 };
    return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.EXCHANGED-never-logged`;
  };
  const envOf = (mode: string) => testEnv({ AI_AGENT_ENABLED: 'true', AGENT_TOKEN_EXCHANGE: mode, AGENT_TOKEN_EXCHANGE_CLIENT_SECRET: SECRET });

  /** Gemini as stubGemini, and the fake Keycloak token endpoint in front of it. */
  function stubBoth(w: World, tokenAnswer: () => Response) {
    const gem = stubGemini(w);
    const model = gem.fetchMock.getMockImplementation()!;
    const tokenCalls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/realms/japan-trip/protocol/openid-connect/token')) {
        tokenCalls.push(String(init.body));
        return tokenAnswer();
      }
      return model(url, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    return { tokenCalls, sent: gem.sent };
  }
  const ok = (sub: string, scope?: string) => () =>
    new Response(JSON.stringify({ access_token: exchanged(sub, scope), token_type: 'Bearer', expires_in: 300 }), { status: 200 });
  const runWith = (sub: string, w: World, mode: string) =>
    call('POST', `/api/agent/trips/${w.trip.id}/runs`, {
      sub,
      env: envOf(mode),
      headers: { 'X-AI-Key': KEY, Authorization: `Bearer ${SUBJECT}` },
      body: { provider: 'gemini', request: REQUEST_TEXT },
    });
  const runs = async () => (await testPool().query('SELECT count(*)::int AS n FROM agent_runs')).rows[0].n as number;

  let lines: string[] = [];
  let restore: () => void = () => {};
  beforeEach(async () => {
    const { __resetTokenExchangeForTests } = await import('../auth/token-exchange');
    __resetTokenExchangeForTests();
    lines = [];
    setMinLogLevel('debug');
    restore = __setLogSinkForTests((_l, line) => lines.push(line));
  });
  afterEach(() => {
    restore();
    setMinLogLevel(process.env.TEST_LOG_LEVEL ?? 'warn');
  });

  it('on: exchanges the caller\'s token for tplan:read, then runs; no token or secret in the log', async () => {
    const w = await world();
    const { tokenCalls } = stubBoth(w, ok('owner'));
    const res = await runWith('owner', w, 'on');
    expect(res.status).toBe(201);
    expect(tokenCalls).toHaveLength(1);
    const form = new URLSearchParams(tokenCalls[0]);
    expect(form.get('subject_token')).toBe(SUBJECT);
    expect(form.get('scope')).toBe('tplan:read');
    const all = lines.join('\n');
    expect(all).toContain('"outcome":"granted"');
    expect(all).not.toContain('SIGNATURE-never-logged');
    expect(all).not.toContain('EXCHANGED-never-logged');
    expect(all).not.toContain(SECRET);
  });

  it('on: Keycloak refusing the exchange is a 503 before the daily count, and the model is never called', async () => {
    const w = await world();
    const { sent } = stubBoth(w, () => new Response('{"error":"access_denied"}', { status: 403 }));
    const res = await runWith('owner', w, 'on');
    expect(res.status).toBe(503);
    expect(res.body['code']).toBe('agent_delegation_unavailable');
    expect(sent).toHaveLength(0);
    expect(await runs()).toBe(0);
  });

  it('on: a token for another person or wider than asked is refused the same way (fail closed)', async () => {
    const w = await world();
    stubBoth(w, ok('editor'));
    expect((await runWith('owner', w, 'on')).status).toBe(503);
    stubBoth(w, ok('owner', 'tplan:read tplan:write'));
    expect((await runWith('owner', w, 'on')).status).toBe(503);
    expect(await runs()).toBe(0);
  });

  it('shadow: a failed exchange is logged and the run goes on as before', async () => {
    const w = await world();
    stubBoth(w, () => new Response('down', { status: 502 }));
    const res = await runWith('owner', w, 'shadow');
    expect(res.status).toBe(201);
    expect(lines.join('\n')).toContain('"outcome":"failed"');
  });

  it('off (the default): no exchange is attempted even with a secret set', async () => {
    const w = await world();
    const { tokenCalls } = stubBoth(w, ok('owner'));
    expect((await runWith('owner', w, 'off')).status).toBe(201);
    expect((await runWith('owner', w, '')).status).toBe(201);
    expect(tokenCalls).toHaveLength(0);
  });
});
