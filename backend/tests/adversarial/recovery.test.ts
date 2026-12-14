/**
 * Adversarial: account recovery by e-mail code
 * (POST /api/auth/recovery/request and /confirm) on the real app and a real
 * Postgres. Only the network edges are faked: the outbound mail HTTP call
 * (Mailpit) and the Keycloak token + Admin API endpoints.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import {
  POLICIES,
  __resetRateLimitsForTests,
  __setRateLimitingEnabledForTests,
} from '../../src/middleware/rate-limit';
import { __setKeycloakAdminTimeoutForTests } from '../../src/auth/keycloak-admin';
import { __settleRecoveryBackgroundForTests } from '../../src/routes/recovery';
import { __settleSecurityNoticesForTests } from '../../src/auth/security-notice';
import { setMinLogLevel } from '../../src/observability/logger';
import {
  createSigner,
  createTestDatabase,
  dropTestDatabase,
  installFakeNetwork,
  makeEnv,
  makeUser,
  client,
  sql,
  type FakeNetwork,
  type Signer,
} from './harness';
import type { Env } from '../../src/types';

const SECRET = 's3cret-recovery-client-secret-0123456789';
const ADMIN_BASE = 'http://kc-internal.test:8080/auth';
const NEW_PASSWORD = 'correct horse battery staple';

let dbUrl: string;
let signer: Signer;
let net: FakeNetwork;
let kc: FakeKeycloak;

// ---------------------------------------------------------------------------
// Fake Keycloak (token + Admin API)
// ---------------------------------------------------------------------------

type Behaviour = 'ok' | '401' | '403' | '500' | '503' | 'throw' | 'hang' | 'garbage';
interface KcUser {
  id: string;
  email: string;
  enabled?: boolean;
  emailVerified?: boolean;
  requiredActions?: string[];
  credentials?: { id: string; type: string }[];
}
interface KcCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}
interface FakeKeycloak {
  users: KcUser[];
  token: Behaviour;
  find: Behaviour;
  reset: Behaviour | '400' | '404';
  /** POST /users/{id}/logout (best effort once the password is set). */
  logout: Behaviour;
  /** GET /users/{id}/credentials and PUT /users/{id}/execute-actions-email (IDP-01). */
  credentials: Behaviour;
  actionsEmail: Behaviour;
  actionEmails: { id: string; actions: unknown; lifespan: string | null }[];
  calls: KcCall[];
  loggedOut: string[];
  passwordSets: { id: string; body: Record<string, unknown> }[];
  beforeReset?: () => Promise<void>;
  /** Base URL the backend is expected to call. */
  base: string;
}

let uuidSeq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, '0')}`;

function installKeycloak(base: string): FakeKeycloak {
  const state: FakeKeycloak = { users: [], token: 'ok', find: 'ok', reset: 'ok', logout: 'ok', credentials: 'ok', actionsEmail: 'ok', actionEmails: [], calls: [], loggedOut: [], passwordSets: [], base };
  const prior = globalThis.fetch;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const apply = async (b: Behaviour | '400' | '404', init: RequestInit, okResponse: () => Response): Promise<Response> => {
    switch (b) {
      case 'ok': return okResponse();
      case '401': case '403': case '500': case '503': case '400': case '404':
        return json(Number(b), { error: 'x', secret_detail: 'do-not-leak' });
      case 'garbage': return new Response('<html>not json</html>', { status: 200 });
      case 'throw': throw new TypeError('fetch failed (fake keycloak down)');
      case 'hang':
        return new Promise<Response>((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(init.signal!.reason));
        });
    }
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const isToken = url.endsWith('/protocol/openid-connect/token');
    const isAdmin = url.includes('/admin/realms/');
    if (!isToken && !isAdmin) return prior(input as RequestInfo, init);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const method = init.method ?? 'GET';
    state.calls.push({ method, url, headers, body: String(init.body ?? '') });
    if (!url.startsWith(state.base)) return json(404, { error: 'wrong base' });

    if (isToken) {
      return apply(state.token, init, () => json(200, { access_token: 'svc-token-abc', token_type: 'Bearer' }));
    }
    if (headers['authorization'] !== 'Bearer svc-token-abc') return json(401, { error: 'no token' });
    if (method === 'GET' && /\/users\?/.test(url)) {
      return apply(state.find, init, () => {
        const q = new URL(url).searchParams;
        const email = (q.get('email') ?? '').toLowerCase();
        return json(200, state.users.filter((u) => u.email.toLowerCase() === email));
      });
    }
    const m = /\/users\/([^/]+)\/reset-password$/.exec(url);
    if (method === 'PUT' && m) {
      await state.beforeReset?.();
      return apply(state.reset, init, () => {
        state.passwordSets.push({ id: m[1]!, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return new Response(null, { status: 204 });
      });
    }
    const u = /\/users\/([^/?]+)(\/[^?]*)?(?:\?.*)?$/.exec(url);
    const user = u && state.users.find((x) => x.id === u[1]);
    if (user) {
      if (method === 'PUT' && !u![2]) {
        Object.assign(user, JSON.parse(String(init.body)) as object);
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && u![2] === '/credentials') return apply(state.credentials, init, () => json(200, user.credentials ?? []));
      if (method === 'PUT' && u![2] === '/execute-actions-email') {
        return apply(state.actionsEmail, init, () => {
          state.actionEmails.push({ id: user.id, actions: JSON.parse(String(init.body)), lifespan: new URL(url).searchParams.get('lifespan') });
          return new Response(null, { status: 204 });
        });
      }
      const cred = /^\/credentials\/([^/]+)$/.exec(u![2] ?? '');
      if (method === 'DELETE' && cred) {
        user.credentials = (user.credentials ?? []).filter((c) => c.id !== cred[1]);
        return new Response(null, { status: 204 });
      }
      if (method === 'POST' && u![2] === '/logout') {
        return apply(state.logout, init, () => {
          state.loggedOut.push(user.id);
          return new Response(null, { status: 204 });
        });
      }
    }
    return json(404, {});
  });
  return state;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let envBase: Env;
const logLines: string[] = [];
let seq = 0;

function reqWith(env: Env) {
  return client(env);
}
const call = (path: string, body: unknown, env: Env = envBase, headers: Record<string, string> = {}) =>
  reqWith(env)('POST', path, { body, headers });
const request = (email: string, env?: Env, headers?: Record<string, string>) =>
  call('/api/auth/recovery/request', { email }, env, headers);
/** The "password was reset" notice is sent in the background: wait for it so the mail log is stable. */
const confirm = async (email: string, code: string, new_password = NEW_PASSWORD, env?: Env) => {
  const res = await call('/api/auth/recovery/confirm', { email, code, new_password }, env);
  await __settleSecurityNoticesForTests();
  return res;
};

async function account(email = `rec${++seq}-${process.pid}@example.test`, opts: { kcUser?: boolean } = {}) {
  await sql(dbUrl, `delete from users where lower(email) = lower($1)`, [email]);
  kc.users = kc.users.filter((u) => u.email.toLowerCase() !== email.toLowerCase());
  // The app row and the Keycloak user share one subject, as after a real first login (SV-01: the reset is bound to it).
  const id = uuid();
  const [row] = await sql<{ id: number }>(
    dbUrl,
    `insert into users (keycloak_id, email, name) values ($1, $2, 'R') returning id`,
    [id, email],
  );
  if (opts.kcUser !== false) kc.users.push({ id, email, enabled: true });
  return { email, userId: row!.id, kcId: id };
}

async function issue(email: string): Promise<string> {
  const res = await request(email);
  expect(res.status).toBe(202);
  await __settleRecoveryBackgroundForTests();
  const code = net.lastCodeFor(email);
  expect(code, 'a recovery code should have been mailed').toMatch(/^\d{6}$/);
  return code!;
}
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

const otpRows = (userId: number) =>
  sql<{ purpose: string; attempts: number; used_at: Date | null }>(
    dbUrl,
    `select purpose, attempts, used_at from email_otp_codes where user_id = $1 order by id`,
    [userId],
  );
const userRow = async (userId: number) =>
  (await sql<{ email_verified_at: Date | null }>(dbUrl, `select email_verified_at from users where id=$1`, [userId]))[0]!;

beforeAll(async () => {
  signer = await createSigner();
  dbUrl = await createTestDatabase('recovery');
  envBase = makeEnv(dbUrl, {
    ENVIRONMENT: 'development',
    KEYCLOAK_RECOVERY_CLIENT_SECRET: SECRET,
    KEYCLOAK_ADMIN_URL: ADMIN_BASE,
  });
}, 60_000);
afterAll(async () => {
  await dropTestDatabase(dbUrl);
});
beforeEach(() => {
  net = installFakeNetwork([signer]);
  kc = installKeycloak(ADMIN_BASE);
  logLines.length = 0;
  setMinLogLevel('debug');
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(async () => {
  await __settleRecoveryBackgroundForTests();
  await __settleSecurityNoticesForTests();
  __setKeycloakAdminTimeoutForTests(undefined);
  __setRateLimitingEnabledForTests(false);
  setMinLogLevel(process.env.TEST_LOG_LEVEL ?? 'warn');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// request
// ---------------------------------------------------------------------------

describe('Keycloak-only recovery challenges', () => {
  async function unfinished() {
    const email = `pending-${++seq}-${process.pid}@example.test`;
    const id = uuid();
    kc.users.push({ id, email, enabled: true, emailVerified: false,
      requiredActions: ['webauthn-register-passwordless'], credentials: [] });
    return { email, id, code: await issue(email) };
  }

  it('wrong guesses do not change credentials and the attempt cap cannot be bypassed', async () => {
    const a = await unfinished();
    for (let i = 0; i < 5; i++) expect((await confirm(a.email, wrong(a.code))).status).toBe(400);
    expect((await confirm(a.email, a.code)).status).toBe(400);
    expect(kc.passwordSets).toHaveLength(0);
  });

  it('expired challenges cannot change credentials', async () => {
    const a = await unfinished();
    await sql(dbUrl, "update pending_recovery set expires_at=now()-interval '1 second' where email=$1", [a.email]);
    expect((await confirm(a.email, a.code)).status).toBe(400);
    expect(kc.passwordSets).toHaveLength(0);
  });

  it('parallel confirms consume a code once', async () => {
    const a = await unfinished();
    const results = await Promise.all(Array.from({ length: 6 }, () => confirm(a.email, a.code)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(kc.passwordSets).toHaveLength(1);
  });

  it.each(['deleted', 'disabled', 'replaced', 'changed_email'] as const)('%s identity cannot inherit a challenge', async (kind) => {
    const a = await unfinished();
    const u = kc.users.find((u) => u.id === a.id)!;
    if (kind === 'deleted') kc.users = kc.users.filter((u) => u.id !== a.id);
    if (kind === 'disabled') u.enabled = false;
    if (kind === 'replaced') u.id = uuid();
    if (kind === 'changed_email') u.email = `changed-${a.email}`;
    expect((await confirm(a.email, a.code)).status).toBe(400);
    expect(kc.passwordSets).toHaveLength(0);
    expect(await sql(dbUrl, 'select id from users where email=$1', [a.email])).toHaveLength(0);
  });

  it('failed cleanup cannot report success or verify the account; a fresh code can finish', async () => {
    const a = await unfinished();
    kc.logout = '503';
    expect((await confirm(a.email, a.code)).status).toBe(503);
    expect(await sql(dbUrl, 'select id from users where email=$1', [a.email])).toHaveLength(0);
    expect((await confirm(a.email, a.code)).status).toBe(400);
    kc.logout = 'ok';
    expect((await confirm(a.email, await issue(a.email))).status).toBe(200);
  });

  it('parallel requests issue only one pending challenge', async () => {
    const email = `parallel-${++seq}@hotmail.com`;
    kc.users.push({ id: uuid(), email, enabled: true });
    await Promise.all(Array.from({ length: 5 }, () => request(email)));
    await __settleRecoveryBackgroundForTests();
    const rows = await sql<{ issued_count: number }>(dbUrl,
      'select issued_count from pending_recovery where email=$1', [email]);
    expect(rows[0]?.issued_count).toBe(1);
  });

  it('trims email boundaries without trimming passwords', async () => {
    const a = await unfinished();
    expect((await confirm(`  ${a.email.toUpperCase()}  `, a.code, ` ${NEW_PASSWORD} `)).status).toBe(200);
    expect(kc.passwordSets.at(-1)?.body.value).toBe(` ${NEW_PASSWORD} `);
  });

  it('password history rejection is a password error, not an outage', async () => {
    const a = await unfinished();
    kc.reset = '400';
    const res = await confirm(a.email, a.code);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'weak_password', reason: 'rejected' });
  });

  it('a first API login racing password reset does not cause a duplicate user or a 500', async () => {
    const a = await unfinished();
    kc.beforeReset = async () => {
      await sql(dbUrl, "insert into users (keycloak_id,email,name) values ($1,$2,'First login')", [a.id, a.email]);
    };
    expect((await confirm(a.email, a.code)).status).toBe(200);
    const rows = await sql<{ name: string; email_verified_at: Date | null }>(dbUrl,
      'select name,email_verified_at from users where keycloak_id=$1', [a.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe('First login');
    expect(rows[0]?.email_verified_at).not.toBeNull();
  });

  it('a different subject claiming the local email is never merged or verified', async () => {
    const a = await unfinished();
    kc.beforeReset = async () => {
      await sql(dbUrl, "insert into users (keycloak_id,email,name) values ($1,$2,'Other identity')", [uuid(), a.email]);
    };
    expect((await confirm(a.email, a.code)).status).toBe(400);
    const rows = await sql<{ email_verified_at: Date | null }>(dbUrl,
      'select email_verified_at from users where email=$1', [a.email]);
    expect(rows[0]?.email_verified_at).toBeNull();
  });
});

describe('POST /api/auth/recovery/request', () => {
  it('interrupted registration: recovers a Keycloak-only account without a previous API login', async () => {
    const email = `unfinished-${++seq}@hotmail.com`;
    const id = uuid();
    kc.users.push({ id, email, enabled: true, emailVerified: false,
      requiredActions: ['webauthn-register-passwordless'], credentials: [] });
    const code = await issue(email);
    expect(await sql(dbUrl, 'select id from users where email=$1', [email])).toHaveLength(0);
    const res = await confirm(email, code);
    expect(res.status).toBe(200);
    expect(kc.passwordSets.at(-1)?.id).toBe(id);
    const rows = await sql<{ keycloak_id: string; email_verified_at: Date | null }>(dbUrl,
      'select keycloak_id, email_verified_at from users where email=$1', [email]);
    expect(rows[0]?.keycloak_id).toBe(id);
    expect(rows[0]?.email_verified_at).not.toBeNull();
    expect((await confirm(email, code)).status).toBe(400);
  });

  it('existing account: 202, generic body, a purpose=recovery code is mailed to the stored address', async () => {
    const a = await account();
    const res = await request(a.email);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ success: true, message: expect.stringMatching(/if an account exists/i) });
    await __settleRecoveryBackgroundForTests();
    expect(net.mails.filter((m) => m.to === a.email)).toHaveLength(1);
    expect(net.mails.at(-1)!.text).toMatch(/\b\d{6}\b/);
    expect((await otpRows(a.userId)).map((r) => r.purpose)).toEqual(['recovery']);
  });

  it('unknown account: byte-identical status, body and headers; nothing sent or stored', async () => {
    const a = await account();
    const known = await request(a.email);
    const unknown = await request(`nobody-${process.pid}@example.test`);
    await __settleRecoveryBackgroundForTests();
    expect(unknown.status).toBe(known.status);
    expect(unknown.text).toBe(known.text);
    for (const h of ['content-type', 'cache-control', 'retry-after']) {
      expect(unknown.headers.get(h)).toBe(known.headers.get(h));
    }
    expect(net.mails.map((m) => m.to)).toEqual([a.email]);
    expect(await otpRows(a.userId)).toHaveLength(1);
  });

  it('a second request while a code is pending, and a mail outage, are still the same 202', async () => {
    const a = await account();
    const first = await request(a.email);
    await __settleRecoveryBackgroundForTests();
    const second = await request(a.email);
    await __settleRecoveryBackgroundForTests();
    expect(second.text).toBe(first.text);
    expect(net.mails.filter((m) => m.to === a.email)).toHaveLength(1);

    const b = await account();
    net.failMail = true;
    const outage = await request(b.email);
    await __settleRecoveryBackgroundForTests();
    expect(outage.status).toBe(202);
    expect(outage.text).toBe(first.text);
    // The undelivered code was retired, so a retry after the outage works.
    net.failMail = false;
    await request(b.email);
    await __settleRecoveryBackgroundForTests();
    expect(net.lastCodeFor(b.email)).toMatch(/^\d{6}$/);
  });

  it('normalises case and whitespace (the same account), and refuses non-addresses with the same 422 for everyone', async () => {
    const a = await account('mixed.case@example.test');
    expect((await request('  Mixed.Case@Example.TEST ')).status).toBe(202);
    await __settleRecoveryBackgroundForTests();
    expect(net.mails.map((m) => m.to)).toEqual([a.email]);

    for (const bad of ['', 'nope', 'a@b', '@x.y', 'a b@c.de', 'a@b@c.de', 'x\u0000@y.zz', 5, null, ['a@b.cc'], { email: 'a@b.cc' }]) {
      const res = await call('/api/auth/recovery/request', { email: bad });
      expect(res.status, JSON.stringify(bad)).toBe(422);
    }
    expect((await call('/api/auth/recovery/request', {})).status).toBe(422);
    expect((await reqWith(envBase)('POST', '/api/auth/recovery/request', { body: '{not json' })).status).toBeGreaterThanOrEqual(400);
  });

  it('works without any Authorization header, and ignores a bogus one', async () => {
    const a = await account();
    expect((await request(a.email)).status).toBe(202);
    const res = await reqWith(envBase)('POST', '/api/auth/recovery/request', {
      body: { email: a.email },
      headers: { Authorization: 'Bearer garbage' },
    });
    expect(res.status).toBe(202);
  });

  it('latency does not tell an existing account from an unknown one (medians within tolerance)', async () => {
    const N = 25;
    const known: number[] = [];
    const unknown: number[] = [];
    const accounts = [];
    for (let i = 0; i < N; i++) accounts.push(await account());
    // warm up the pool and the module graph
    await request(`warm-${process.pid}@example.test`);
    for (let i = 0; i < N; i++) {
      let t = performance.now();
      await request(accounts[i]!.email);
      known.push(performance.now() - t);
      await __settleRecoveryBackgroundForTests();
      t = performance.now();
      await request(`ghost${i}-${process.pid}@example.test`);
      unknown.push(performance.now() - t);
    }
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
    expect(Math.abs(median(known) - median(unknown))).toBeLessThan(20);
  });

  it('recovery not configured (no client secret): 503 try_again_later for every address alike, nothing mailed', async () => {
    const a = await account();
    const off = makeEnv(dbUrl, { ENVIRONMENT: 'development' });
    const r1 = await request(a.email, off);
    const r2 = await request('who@example.test', off);
    expect(r1.status).toBe(503);
    expect(r1.text).toBe(r2.text);
    expect(r1.body).toMatchObject({ success: false, error: 'try_again_later', code: 'service_unavailable' });
    expect(net.mails).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// confirm: happy path and Keycloak interaction
// ---------------------------------------------------------------------------

describe('POST /api/auth/recovery/confirm', () => {
  it('request → code → confirm: sets the password via the Admin API, marks the e-mail verified, spends the code', async () => {
    const a = await account();
    const code = await issue(a.email);
    const res = await confirm(a.email, code);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });

    // Exactly: token, find by exact e-mail, reset-password.
    expect(kc.calls.map((c) => `${c.method} ${c.url.replace(ADMIN_BASE, '')}`)).toEqual([
      'POST /realms/japan-trip/protocol/openid-connect/token',
      `GET /admin/realms/japan-trip/users?email=${encodeURIComponent(a.email)}&exact=true&max=5`,
      `PUT /admin/realms/japan-trip/users/${a.kcId}/reset-password`,
      // Never-verified account: credentials other than the password are purged.
      `GET /admin/realms/japan-trip/users/${a.kcId}/credentials`,
      `POST /admin/realms/japan-trip/users/${a.kcId}/logout`,
    ]);
    const form = new URLSearchParams(kc.calls[0]!.body);
    expect(Object.fromEntries(form)).toEqual({
      grant_type: 'client_credentials',
      client_id: 'travelmap-recovery',
      client_secret: SECRET,
    });
    expect(kc.passwordSets).toEqual([
      { id: a.kcId, body: { type: 'password', value: NEW_PASSWORD, temporary: false } },
    ]);

    expect((await userRow(a.userId)).email_verified_at).toBeInstanceOf(Date);
    const rows = await otpRows(a.userId);
    expect(rows[0]!.used_at).not.toBeNull();
    // Replay of the same code: refused, Keycloak untouched.
    const before = kc.calls.length;
    expect((await confirm(a.email, code)).status).toBe(400);
    expect(kc.calls.length).toBe(before);
  });

  // RI-01: the squatting case. The attacker pre-registered the victim's address and holds an access token
  // (the API refuses it with 403 while the address is unverified). Recovery marks the address verified, which
  // used to turn that token into full access for the rest of its lifetime.
  it('RI-01: a token issued before the recovery is refused (401 token_revoked) even though the address is now verified; a fresh one works', async () => {
    const issuedAt = Math.floor(Date.now() / 1000) - 60;
    const u = await makeUser(signer, { sub: uuid(), email_verified: false, iat: issuedAt, exp: issuedAt + 3600 });
    await sql(dbUrl, `insert into users (keycloak_id, email, name) values ($1,$2,'R')`, [u.sub, u.email]);
    kc.users.push({ id: u.sub, email: u.email, enabled: true });
    const strict = { ...envBase, REQUIRE_VERIFIED_EMAIL: 'true' } as Env;
    const api = client(strict);
    expect((await api('GET', '/api/trips', { token: u.token })).status).toBe(403);

    const code = await issue(u.email);
    expect((await confirm(u.email, code)).status).toBe(200);

    for (const path of ['/api/trips', '/api/users/me', '/api/users/me/trips']) {
      const res = await api('GET', path, { token: u.token });
      expect(res.status, path).toBe(401);
      expect(res.body).toMatchObject({ success: false, error: 'token_revoked', code: 'token_revoked' });
    }
    const patch = await api('PATCH', '/api/users/me', { token: u.token, body: { name: 'Squatter' } });
    expect(patch.status).toBe(401);
    const [raw] = await sql<{ tokens_valid_after: Date | null; email_verified_at: Date | null }>(dbUrl, `select tokens_valid_after, email_verified_at from users where keycloak_id = $1`, [u.sub]);
    expect(raw!.tokens_valid_after).toBeInstanceOf(Date);
    expect(raw!.email_verified_at).toBeInstanceOf(Date);

    // The person signs in again after the recovery: a token issued now is current.
    const fresh = await makeUser(signer, { sub: u.sub, email: u.email, email_verified: false });
    expect((await api('GET', '/api/trips', { token: fresh.token })).status).toBe(200);
    expect((await api('GET', '/api/users/me', { token: fresh.token })).status).toBe(200);
  });

  it('RI-01: the 401 carries the invalid_token challenge, and only the recovered account is cut off', async () => {
    const issuedAt = Math.floor(Date.now() / 1000) - 60;
    const mine = await makeUser(signer, { sub: uuid(), iat: issuedAt, exp: issuedAt + 3600 });
    const other = await makeUser(signer, { sub: uuid(), iat: issuedAt, exp: issuedAt + 3600 });
    for (const u of [mine, other]) {
      await sql(dbUrl, `insert into users (keycloak_id, email, name) values ($1,$2,'R')`, [u.sub, u.email]);
    }
    kc.users.push({ id: mine.sub, email: mine.email, enabled: true });
    const api = client({ ...envBase, REQUIRE_VERIFIED_EMAIL: 'true' } as Env);
    const code = await issue(mine.email);
    expect((await confirm(mine.email, code)).status).toBe(200);
    const res = await api('GET', '/api/trips', { token: mine.token });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    expect((await api('GET', '/api/trips', { token: other.token })).status).toBe(200);
  });

  it('RI-01: a failed recovery (Keycloak refuses) leaves the epoch alone', async () => {
    const issuedAt = Math.floor(Date.now() / 1000) - 60;
    const u = await makeUser(signer, { sub: uuid(), iat: issuedAt, exp: issuedAt + 3600 });
    await sql(dbUrl, `insert into users (keycloak_id, email, name) values ($1,$2,'R')`, [u.sub, u.email]);
    kc.users.push({ id: u.sub, email: u.email, enabled: true });
    kc.reset = '500';
    const code = await issue(u.email);
    expect((await confirm(u.email, code)).status).toBe(503);
    const [row] = await sql<{ tokens_valid_after: Date | null }>(dbUrl, `select tokens_valid_after from users where keycloak_id = $1`, [u.sub]);
    expect(row!.tokens_valid_after).toBeNull();
    const api = client({ ...envBase, REQUIRE_VERIFIED_EMAIL: 'true' } as Env);
    expect((await api('GET', '/api/trips', { token: u.token })).status).toBe(200);
  });

  it('uses KEYCLOAK_URL when KEYCLOAK_ADMIN_URL is unset, a custom client id, and tolerates trailing slashes / a path prefix', async () => {
    const a = await account();
    kc.base = 'http://kc.test';
    const env = makeEnv(dbUrl, {
      ENVIRONMENT: 'development',
      KEYCLOAK_RECOVERY_CLIENT_SECRET: SECRET,
      KEYCLOAK_RECOVERY_CLIENT_ID: 'custom-recovery',
    });
    const code = await issue(a.email);
    expect((await confirm(a.email, code, NEW_PASSWORD, env)).status).toBe(200);
    expect(new URLSearchParams(kc.calls[0]!.body).get('client_id')).toBe('custom-recovery');

    const b = await account();
    kc.base = 'http://kc.test/auth';
    kc.calls.length = 0;
    const withPrefix = makeEnv(dbUrl, {
      ENVIRONMENT: 'development',
      KEYCLOAK_RECOVERY_CLIENT_SECRET: SECRET,
      KEYCLOAK_ADMIN_URL: 'http://kc.test/auth///',
    });
    const code2 = await issue(b.email);
    expect((await confirm(b.email, code2, NEW_PASSWORD, withPrefix)).status).toBe(200);
    expect(kc.calls[0]!.url).toBe('http://kc.test/auth/realms/japan-trip/protocol/openid-connect/token');
  });

  it('only the account behind the code is changed: the wrong e-mail, an unknown e-mail and a wrong code are one indistinguishable 400', async () => {
    const a = await account();
    const b = await account();
    const code = await issue(a.email);
    const good = await confirm(a.email, wrong(code));
    const otherAccount = await confirm(b.email, code); // b has no pending code at all
    const unknown = await confirm(`ghost-${process.pid}@example.test`, code);
    for (const r of [good, otherAccount, unknown]) {
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ success: false, error: 'invalid_code' });
    }
    expect(good.text).toBe(unknown.text);
    expect(otherAccount.text).toBe(unknown.text);
    expect(kc.passwordSets).toEqual([]);
    // b's own request does not make a's code valid for b.
    const bCode = await issue(b.email);
    expect((await confirm(b.email, code === bCode ? wrong(code) : code)).status).toBe(400);
    expect(kc.passwordSets).toEqual([]);
  });

  it('a login or e-mail-verification code can not recover an account', async () => {
    const a = await account();
    for (const purpose of ['login', 'email_verify']) {
      await sql(
        dbUrl,
        `insert into email_otp_codes (user_id, code_hash, purpose, expires_at) values ($1, $2, $3, now() + interval '5 minutes')`,
        [a.userId, 'x'.repeat(44), purpose],
      );
    }
    expect((await confirm(a.email, '123456')).status).toBe(400);
    expect(kc.calls).toEqual([]);
  });

  it('expired code → 400 and Keycloak untouched', async () => {
    const a = await account();
    const code = await issue(a.email);
    await sql(dbUrl, `update email_otp_codes set expires_at = now() - interval '1 second' where user_id=$1`, [a.userId]);
    expect((await confirm(a.email, code)).status).toBe(400);
    expect(kc.calls).toEqual([]);
  });

  it('brute force: 50 parallel guesses evaluate at most 5, then the code is dead (even the right one)', async () => {
    const a = await account();
    const code = await issue(a.email);
    const results = await Promise.all(Array.from({ length: 50 }, () => confirm(a.email, wrong(code))));
    expect(results.every((r) => r.status === 400 && r.text === results[0]!.text)).toBe(true);
    expect((await otpRows(a.userId))[0]!.attempts).toBeLessThanOrEqual(5);
    expect((await confirm(a.email, code)).status).toBe(400);
    expect(kc.calls).toEqual([]);
    expect((await userRow(a.userId)).email_verified_at).toBeNull();
  });

  it('5 parallel confirms with the right code: exactly one succeeds and Keycloak is called once', async () => {
    const a = await account();
    const code = await issue(a.email);
    const results = await Promise.all(Array.from({ length: 5 }, () => confirm(a.email, code)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status !== 200).every((r) => r.status === 400)).toBe(true);
    expect(kc.passwordSets).toHaveLength(1);
  });

  it('50 parallel confirms with the right code: never more than one success, never more than one reset', async () => {
    const a = await account();
    const code = await issue(a.email);
    const results = await Promise.all(Array.from({ length: 50 }, () => confirm(a.email, code)));
    expect(results.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
    expect(kc.passwordSets.length).toBeLessThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// confirm: password policy
// ---------------------------------------------------------------------------

describe('SV-01 / BE-01: the reset is bound to the account behind the code', () => {
  it('stale stored address now owned by another Keycloak identity: 422 recovery_unavailable, the other account untouched', async () => {
    // Annex 12 script: A changed their address in Keycloak and never came back to the app; B took A's old address.
    const a = await account();
    const kcA = kc.users.find((u) => u.id === a.kcId)!;
    kcA.email = `moved-${a.email}`;
    const b = { id: uuid(), email: a.email, enabled: true, emailVerified: true, credentials: [{ id: uuid(), type: 'webauthn-passwordless' }] };
    kc.users.push(b);
    const code = await issue(a.email);
    const res = await confirm(a.email, code);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ success: false, error: 'recovery_unavailable', code: 'recovery_unavailable' });
    // B keeps exactly the credentials it had and keeps its sessions; nothing was written for A either.
    expect(kc.passwordSets).toEqual([]);
    expect(b.credentials.map((c) => c.type)).toEqual(['webauthn-passwordless']);
    expect(kc.loggedOut).toEqual([]);
    expect((await userRow(a.userId)).email_verified_at).toBeNull();
    const epoch = await sql<{ tokens_valid_after: Date | null }>(dbUrl, 'select tokens_valid_after from users where id=$1', [a.userId]);
    expect(epoch[0]!.tokens_valid_after).toBeNull();
  });

  it('the reset call goes to the subject of the app row, never to a search result for another id', async () => {
    const a = await account();
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(200);
    expect(kc.passwordSets.map((p) => p.id)).toEqual([a.kcId]);
  });

  it('an account being deleted gets no code and no reset (same 202, same 400)', async () => {
    const a = await account();
    await sql(dbUrl, `update users set deletion_state = 'deleting' where id = $1`, [a.userId]);
    const res = await request(a.email);
    expect(res.status).toBe(202);
    await __settleRecoveryBackgroundForTests();
    expect(net.lastCodeFor(a.email)).toBeUndefined();
    const bad = await confirm(a.email, '123456');
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ success: false, error: 'invalid_code' });
    expect(kc.passwordSets).toEqual([]);
  });

  it('a code issued before the deletion started cannot reset the account afterwards', async () => {
    const a = await account();
    const code = await issue(a.email);
    await sql(dbUrl, `update users set deletion_state = 'deleting' where id = $1`, [a.userId]);
    expect((await confirm(a.email, code)).status).toBe(400);
    expect(kc.passwordSets).toEqual([]);
  });
});

describe('AU-02: cumulative cap on failed guesses per account (24 h)', () => {
  it('after 10 failed guesses across several codes the purpose is locked: even the right code is refused', async () => {
    const a = await account();
    let failures = 0;
    while (failures < 10) {
      const code = await issue(a.email);
      for (let i = 0; i < 4 && failures < 10; i++, failures++) expect((await confirm(a.email, wrong(code))).status).toBe(400);
      // Spend what is left of this code so the next request issues a fresh one.
      await sql(dbUrl, `update email_otp_codes set used_at = now() where user_id = $1 and used_at is null`, [a.userId]);
    }
    await sql(dbUrl, `delete from email_otp_codes where user_id = $1`, [a.userId]); // skip the hourly issue cap
    const code = await issue(a.email);
    const res = await confirm(a.email, code);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, error: 'invalid_code' });
    expect(kc.passwordSets).toEqual([]);
    const [row] = await sql<{ failures: number }>(dbUrl, `select failures from otp_failures where subject = $1 and purpose = 'recovery'`, [`u:${a.userId}`]);
    expect(row!.failures).toBe(10);
  });

  it('a window older than 24 hours starts again: the right code works', async () => {
    const a = await account();
    await sql(dbUrl, `insert into otp_failures (subject, purpose, window_started_at, failures) values ($1, 'recovery', now() - interval '25 hours', 10)`, [`u:${a.userId}`]);
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(200);
  });

  it('the cap is per purpose: a locked recovery does not lock anything else', async () => {
    const a = await account();
    await sql(dbUrl, `insert into otp_failures (subject, purpose, failures) values ($1, 'login', 10)`, [`u:${a.userId}`]);
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(200);
  });

  it('Keycloak-only recovery: 10 failures of the account from other networks alone lock nobody out (no address stored)', async () => {
    // Before, this account-wide count of 10 locked the purpose for everyone: the outsider lockout this test now rules out.
    const email = `cap-pending-${++seq}-${process.pid}@example.test`;
    const id = uuid();
    kc.users.push({ id, email, enabled: true, emailVerified: false, requiredActions: [], credentials: [] });
    await sql(dbUrl, `insert into otp_failures (subject, purpose, failures) values ($1, 'recovery', 10)`, [`k:${id}`]);
    const code = await issue(email);
    expect((await confirm(email, code)).status).toBe(200);
    const rows = await sql<{ subject: string }>(dbUrl, `select subject from otp_failures where subject like 'k:%' and subject = $1`, [`k:${id}`]);
    expect(rows[0]!.subject).not.toContain('@');
  });

  it('a wrong guess on a Keycloak-only challenge counts toward the cap', async () => {
    const email = `cap-pending2-${++seq}-${process.pid}@example.test`;
    const id = uuid();
    kc.users.push({ id, email, enabled: true, emailVerified: false, requiredActions: [], credentials: [] });
    const code = await issue(email);
    expect((await confirm(email, wrong(code))).status).toBe(400);
    const [row] = await sql<{ failures: number }>(dbUrl, `select failures from otp_failures where subject = $1`, [`k:${id}`]);
    expect(row!.failures).toBe(1);
  });
});

describe('AU-02 without outsider lockout: recovery failures are counted per account AND requesting network', () => {
  // /recovery/request and /confirm are unauthenticated and keyed by an address in the body: anyone who knows the
  // address could spend the account's 10 daily failures and lock its owner out of recovery every day. The cap now
  // counts per (account, keyed hash of the client network), and a locked guesser never spends a pending code.
  const from = (peer: string) =>
    ({ ...envBase, incoming: { socket: { remoteAddress: peer } } }) as unknown as Env;
  const ATTACKER = '203.0.113.90';
  const OWNER = '198.51.100.20';
  const confirmFrom = async (env: Env, email: string, code: string) => {
    const res = await call('/api/auth/recovery/confirm', { email, code, new_password: NEW_PASSWORD }, env);
    await __settleSecurityNoticesForTests();
    return res;
  };

  it('10 wrong guesses from one network: that network stays locked, the right code from another network recovers', async () => {
    const a = await account();
    let failures = 0;
    while (failures < 10) {
      const code = await issue(a.email);
      for (let i = 0; i < 4 && failures < 10; i++, failures++) {
        expect((await confirmFrom(from(ATTACKER), a.email, wrong(code))).status).toBe(400);
      }
      await sql(dbUrl, `update email_otp_codes set used_at = now() where user_id = $1 and used_at is null`, [a.userId]);
    }
    await sql(dbUrl, `delete from email_otp_codes where user_id = $1`, [a.userId]); // skip the hourly issue cap
    const code = await issue(a.email);

    // The attacker's network is at its cap: even the right code is refused there...
    const locked = await confirmFrom(from(ATTACKER), a.email, code);
    expect(locked.status).toBe(400);
    expect(locked.body).toMatchObject({ success: false, error: 'invalid_code' });
    expect(kc.passwordSets).toEqual([]);
    // ...and that refusal neither burned the freshly issued code nor spent one of its guesses.
    expect(await otpRows(a.userId)).toEqual([{ purpose: 'recovery', attempts: 0, used_at: null }]);

    // The owner, from another network, recovers with that same code.
    expect((await confirmFrom(from(OWNER), a.email, code)).status).toBe(200);
    expect(kc.passwordSets).toHaveLength(1);

    const rows = await sql<{ subject: string; failures: number }>(
      dbUrl, `select subject, failures from otp_failures where purpose = 'recovery' and (subject = $1 or subject like $2) order by subject`,
      [`u:${a.userId}`, `u:${a.userId}|r:%`]);
    expect(rows.map((r) => r.failures)).toEqual([10, 10]); // the account total, and the attacker's network
    expect(rows[1]!.subject).not.toContain(ATTACKER); // a keyed hash, never the address
    expect(rows[1]!.subject).not.toContain('203.0.113');
  });

  it('the attacker network stays locked for the next code too, while the owner network has its own allowance', async () => {
    const a = await account();
    for (let round = 0; round < 3; round++) {
      const code = await issue(a.email);
      for (let i = 0; i < 4; i++) await confirmFrom(from(ATTACKER), a.email, wrong(code));
      await sql(dbUrl, `update email_otp_codes set used_at = now() where user_id = $1 and used_at is null`, [a.userId]);
    }
    await sql(dbUrl, `delete from email_otp_codes where user_id = $1`, [a.userId]);
    const code = await issue(a.email);
    for (let i = 0; i < 3; i++) expect((await confirmFrom(from(ATTACKER), a.email, code)).status).toBe(400);
    expect(await otpRows(a.userId)).toEqual([{ purpose: 'recovery', attempts: 0, used_at: null }]);
    // A typo by the owner counts against the owner's own network only, and the right code still works after it.
    expect((await confirmFrom(from(OWNER), a.email, wrong(code))).status).toBe(400);
    expect((await confirmFrom(from(OWNER), a.email, code)).status).toBe(200);
  });

  it('Keycloak-only challenge: 10 wrong guesses from one network never lock the owner out or burn the next challenge', async () => {
    const email = `lockout-pending-${++seq}-${process.pid}@example.test`;
    const id = uuid();
    kc.users.push({ id, email, enabled: true, emailVerified: false, requiredActions: [], credentials: [] });
    for (let round = 0; round < 2; round++) {
      const code = await issue(email);
      for (let i = 0; i < 5; i++) expect((await confirmFrom(from(ATTACKER), email, wrong(code))).status).toBe(400);
      await sql(dbUrl, `update pending_recovery set used_at = now() where email = $1`, [email]);
    }
    const code = await issue(email);
    expect((await confirmFrom(from(ATTACKER), email, code)).status).toBe(400);
    const [pending] = await sql<{ attempts: number; used_at: Date | null }>(dbUrl, 'select attempts, used_at from pending_recovery where email = $1', [email]);
    expect(pending).toEqual({ attempts: 0, used_at: null });
    expect((await confirmFrom(from(OWNER), email, code)).status).toBe(200);
    expect(kc.passwordSets).toHaveLength(1);
  });

  it('under a spread attack (50 failures on the account), a network with 3 failures is locked; a clean one still recovers', async () => {
    const a = await account();
    await sql(dbUrl, `insert into otp_failures (subject, purpose, failures) values ($1, 'recovery', 50)`, [`u:${a.userId}`]);
    const code = await issue(a.email);
    for (let i = 0; i < 3; i++) expect((await confirmFrom(from('203.0.113.91'), a.email, wrong(code))).status).toBe(400);
    expect((await confirmFrom(from('203.0.113.91'), a.email, code)).status).toBe(400);
    expect(kc.passwordSets).toEqual([]);
    expect((await confirmFrom(from(OWNER), a.email, code)).status).toBe(200);
  });
});

describe('password policy (enforced before Keycloak, without burning a guess)', () => {
  const email = 'policy.user@example.test';
  const cases: [string, string, string][] = [
    ['11 characters', 'a'.repeat(11), 'too_short'],
    ['empty', '', 'too_short'],
    ['129 characters', 'a'.repeat(129), 'too_long'],
    ['2 000 characters', 'a'.repeat(2000), 'too_long'],
    ['NUL inside', 'valid password\u0000tail', 'contains_nul'],
    ['only NUL bytes', '\u0000'.repeat(20), 'contains_nul'],
    ['whitespace only', ' '.repeat(14), 'blank'],
    ['equal to the e-mail', email, 'matches_email'],
    ['the e-mail in other case', email.toUpperCase(), 'matches_email'],
    ['e-mail with a prefix', `x-${email}`, 'matches_email'],
    ['contained in the e-mail', 'policy.user@e', 'matches_email'],
    ['full-width look-alike of the e-mail', 'ｐｏｌｉｃｙ．ｕｓｅｒ＠ｅｘａｍｐｌｅ．ｔｅｓｔ', 'matches_email'],
    ['11 emoji (code points, not UTF-16 units)', '😀'.repeat(11), 'too_short'],
    ['129 emoji', '😀'.repeat(129), 'too_long'],
  ];
  it.each(cases)('%s → 422 weak_password/%s', async (_n, password, reason) => {
    const a = await account(email);
    const code = await issue(a.email);
    const res = await confirm(a.email, code, password);
    // The 2 000-char case passes the size bound of the schema; anything bigger is a plain 422 validation error.
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ success: false, error: 'weak_password', code: 'weak_password', reason });
    expect(kc.calls).toEqual([]);
    expect((await otpRows(a.userId))[0]!.attempts).toBe(0);
    // The code survives a rejected password.
    expect((await confirm(a.email, code)).status).toBe(200);
  });

  it.each([
    ['exactly 12 characters', 'abcdefghijkl'],
    ['exactly 128 characters', 'p'.repeat(128)],
    ['12 emoji', '😀'.repeat(12)],
    ['128 emoji', '😀'.repeat(128)],
    ['accents and combining marks', 'Ünïcödé-pässwörd-é'],
    ['CJK', '日本語のパスワードです長い'],
    ['spaces inside', 'correct horse battery'],
    ['quotes, backslashes and JSON-ish text', '"\\{}[],\' pass\\u0000word'],
  ])('accepted and passed to Keycloak byte for byte: %s', async (_n, password) => {
    const a = await account();
    const code = await issue(a.email);
    expect((await confirm(a.email, code, password)).status).toBe(200);
    expect(kc.passwordSets[0]!.body['value']).toBe(password);
  });

  it('a 1 MB password is refused as a validation error, with no work done', async () => {
    const a = await account();
    const code = await issue(a.email);
    const res = await confirm(a.email, code, 'p'.repeat(1_000_000));
    expect(res.status).toBe(422);
    expect(kc.calls).toEqual([]);
    expect((await otpRows(a.userId))[0]!.attempts).toBe(0);
  });

  it('non-string passwords and missing fields are validation errors', async () => {
    const a = await account();
    for (const bad of [123456789012, null, ['x'.repeat(12)], { a: 1 }, undefined]) {
      const res = await call('/api/auth/recovery/confirm', { email: a.email, code: '123456', new_password: bad });
      expect(res.status).toBe(422);
    }
  });

  it('the password policy answer does not depend on whether the account exists', async () => {
    const a = await account('real.user@example.test');
    const known = await confirm(a.email, '123456', 'short');
    const unknown = await confirm('nobody.here@example.test', '123456', 'short');
    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
  });
});

// ---------------------------------------------------------------------------
// confirm: Keycloak failures
// ---------------------------------------------------------------------------

describe('Keycloak Admin API failures', () => {
  const UNAVAILABLE = { success: false, error: 'try_again_later', code: 'service_unavailable' };

  async function attempt(setup: (a: { email: string; kcId: string }) => void) {
    const a = await account();
    setup(a);
    const code = await issue(a.email);
    const res = await confirm(a.email, code);
    return { a, code, res };
  }

  it.each([
    ['token endpoint 401 (rotated secret)', () => (kc.token = '401')],
    ['token endpoint 403', () => (kc.token = '403')],
    ['token endpoint 500', () => (kc.token = '500')],
    ['token endpoint unparseable', () => (kc.token = 'garbage')],
    ['token endpoint unreachable', () => (kc.token = 'throw')],
    ['user search 401', () => (kc.find = '401')],
    ['user search 403 (missing view-users)', () => (kc.find = '403')],
    ['user search 500', () => (kc.find = '500')],
    ['user search unparseable', () => (kc.find = 'garbage')],
    ['user search unreachable', () => (kc.find = 'throw')],
    ['reset 401', () => (kc.reset = '401')],
    ['reset 403 (missing manage-users)', () => (kc.reset = '403')],
    ['reset 500', () => (kc.reset = '500')],
    ['reset 503', () => (kc.reset = '503')],
    ['reset unreachable', () => (kc.reset = 'throw')],
  ])('%s → generic 503, nothing leaked, the code is given back and the retry succeeds', async (_n, setup) => {
    const { a, code, res } = await attempt(() => setup());
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject(UNAVAILABLE);
    expect(res.text).not.toMatch(/keycloak|secret|token|do-not-leak|svc-token|travelmap-recovery/i);
    expect((await userRow(a.userId)).email_verified_at).toBeNull();
    expect(kc.passwordSets).toEqual([]);
    // Back to normal: the same code still works.
    kc.token = kc.find = kc.reset = 'ok';
    expect((await confirm(a.email, code)).status).toBe(200);
    expect(kc.passwordSets).toHaveLength(1);
  });

  it.each([
    ['token', () => (kc.token = 'hang')],
    ['user search', () => (kc.find = 'hang')],
    ['reset', () => (kc.reset = 'hang')],
  ])('a hanging %s call times out → generic 503 (not a hung request)', async (_n, setup) => {
    __setKeycloakAdminTimeoutForTests(60);
    const started = performance.now();
    const { res } = await attempt(() => setup());
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject(UNAVAILABLE);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('user not in Keycloak → 422 recovery_unavailable (code spent), password never set', async () => {
    const a = await account(undefined, { kcUser: false });
    const code = await issue(a.email);
    const res = await confirm(a.email, code);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ success: false, error: 'recovery_unavailable', code: 'recovery_unavailable' });
    expect(kc.passwordSets).toEqual([]);
    expect((await userRow(a.userId)).email_verified_at).toBeNull();
    expect((await confirm(a.email, code)).status).toBe(400);
  });

  it('two Keycloak users with that e-mail → refused (never guess), no password set', async () => {
    const a = await account();
    kc.users.push({ id: uuid(), email: a.email.toUpperCase(), enabled: true });
    const code = await issue(a.email);
    const res = await confirm(a.email, code);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'recovery_unavailable' });
    expect(kc.passwordSets).toEqual([]);
  });

  it('a disabled Keycloak user is not recoverable; a near-match returned by the search is ignored', async () => {
    const a = await account(undefined, { kcUser: false });
    kc.users.push({ id: uuid(), email: a.email, enabled: false });
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).body).toMatchObject({ error: 'recovery_unavailable' });

    const b = await account(undefined, { kcUser: false });
    // A search that returns somebody else (substring match in an old Keycloak) must not be acted on.
    kc.users.push({ id: uuid(), email: `x${b.email}`, enabled: true });
    const orig = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/\/users\?/.test(url)) {
        return new Response(JSON.stringify([{ id: uuid(), email: `x${b.email}`, enabled: true }]), { status: 200 });
      }
      return orig(input, init);
    });
    const code2 = await issue(b.email);
    expect((await confirm(b.email, code2)).body).toMatchObject({ error: 'recovery_unavailable' });
    expect(kc.passwordSets).toEqual([]);
  });

  it('a malicious Keycloak user id never reaches the URL path', async () => {
    const a = await account(undefined, { kcUser: false });
    kc.users.push({ id: '../../master/users/x', email: a.email, enabled: true });
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).body).toMatchObject({ error: 'recovery_unavailable' });
    expect(kc.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it("Keycloak's own policy refusing the password (400) → 422 weak_password/rejected, code given back", async () => {
    const a = await account();
    kc.reset = '400';
    const code = await issue(a.email);
    const res = await confirm(a.email, code, 'Password1234!');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'weak_password', reason: 'rejected' });
    expect(res.text).not.toContain('do-not-leak');
    kc.reset = 'ok';
    expect((await confirm(a.email, code, 'a-different-longer-password')).status).toBe(200);
  });

  it('not configured → weak passwords are still 422 (no account needed), anything else is the generic 503', async () => {
    const a = await account();
    const code = await issue(a.email);
    const off = makeEnv(dbUrl, { ENVIRONMENT: 'development' });
    expect((await confirm(a.email, code, 'short', off)).status).toBe(422);
    const res = await confirm(a.email, code, NEW_PASSWORD, off);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject(UNAVAILABLE);
    // Nothing was spent: it works once configured.
    expect((await confirm(a.email, code)).status).toBe(200);
  });
});

describe('after the password is set', () => {
  it('removes the pending passkey-enrolment required action (and only that one)', async () => {
    const a = await account();
    const user = kc.users.find((u) => u.id === a.kcId)!;
    user.requiredActions = ['webauthn-register-passwordless', 'UPDATE_PROFILE'];
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(200);
    expect(user.requiredActions).toEqual(['UPDATE_PROFILE']);
  });

  it('unverified (squatting) account: other credentials are deleted, the password kept, sessions ended', async () => {
    const a = await account(); // email_verified_at is NULL
    const user = kc.users.find((u) => u.id === a.kcId)!;
    user.credentials = [
      { id: uuid(), type: 'password' },
      { id: uuid(), type: 'webauthn-passwordless' },
      { id: uuid(), type: 'webauthn' },
    ];
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(200);
    expect(user.credentials.map((c) => c.type)).toEqual(['password']);
    expect(kc.loggedOut).toEqual([a.kcId]);
  });

  it('a verified account with a password keeps its passkeys but loses every session (SESS-AUDIT-03)', async () => {
    const a = await account();
    await sql(dbUrl, `update users set email_verified_at = now() where id = $1`, [a.userId]);
    const user = kc.users.find((u) => u.id === a.kcId)!;
    user.credentials = [{ id: uuid(), type: 'webauthn-passwordless' }, { id: uuid(), type: 'password' }];
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(200);
    expect(user.credentials).toHaveLength(2);
    // Token, find, the credential read (IDP-01), reset-password, then the logout of the whole account: no deletion.
    expect(kc.calls.map((c) => `${c.method} ${c.url.replace(ADMIN_BASE, '')}`).slice(2)).toEqual([
      `GET /admin/realms/japan-trip/users/${a.kcId}/credentials`,
      `PUT /admin/realms/japan-trip/users/${a.kcId}/reset-password`,
      `POST /admin/realms/japan-trip/users/${a.kcId}/logout`,
    ]);
    expect(kc.loggedOut).toEqual([a.kcId]);
  });

  it('only the recovered account is logged out, not the other users', async () => {
    const a = await account();
    const other = await account();
    await sql(dbUrl, `update users set email_verified_at = now() where id = $1`, [a.userId]);
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(200);
    expect(kc.loggedOut).toEqual([a.kcId]);
    expect(kc.loggedOut).not.toContain(other.kcId);
  });

  it.each(['500', '403', 'throw'] as const)('a failing session logout (%s) does not undo or fail the recovery', async (failure) => {
    const a = await account();
    await sql(dbUrl, `update users set email_verified_at = now() where id = $1`, [a.userId]);
    kc.logout = failure;
    const code = await issue(a.email);
    const res = await confirm(a.email, code);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(kc.passwordSets).toHaveLength(1);
    expect(kc.loggedOut).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

describe('log hygiene', () => {
  it('no code, password, e-mail, client secret or Keycloak token appears in any log line, success or failure', async () => {
    const a = await account();
    const code = await issue(a.email);
    kc.reset = '500';
    await confirm(a.email, code); // failure path
    kc.reset = 'ok';
    kc.token = '401';
    await confirm(a.email, code);
    kc.token = 'ok';
    const distinctive = 'zQ9-distinct-password-value';
    expect((await confirm(a.email, code, distinctive)).status).toBe(200);
    await confirm(a.email, wrong(code), distinctive);
    await confirm('ghost@example.test', code, distinctive);
    await request('ghost@example.test');
    net.failMail = true;
    const b = await account();
    await request(b.email);
    await __settleRecoveryBackgroundForTests();

    const all = logLines.join('\n');
    expect(all.length).toBeGreaterThan(0);
    for (const secret of [code, distinctive, NEW_PASSWORD, SECRET, 'svc-token-abc', a.email, b.email, 'ghost@example.test']) {
      expect(all, `log leaked ${secret.slice(0, 6)}…`).not.toContain(secret);
    }
  });
});

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

describe('rate limits (no oracle: the same buckets for known and unknown addresses)', () => {
  beforeEach(() => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
  });
  const from = (peer: string, extra: Record<string, string> = {}) =>
    ({ ...makeEnv(dbUrl, { ENVIRONMENT: 'development', KEYCLOAK_RECOVERY_CLIENT_SECRET: SECRET, KEYCLOAK_ADMIN_URL: ADMIN_BASE, ...extra }), incoming: { socket: { remoteAddress: peer } } }) as unknown as Env;

  it('request, per address: the 4th within the window is 429 for an existing and for an unknown address alike', async () => {
    const known = await account();
    const env = from('203.0.113.70');
    const ghost = `ghost-${process.pid}@example.test`;
    for (const email of [known.email, ghost]) {
      const statuses: number[] = [];
      for (let i = 0; i < POLICIES.recoveryRequestPerEmail.limit + 2; i++) {
        statuses.push((await request(i % 2 ? email.toUpperCase() : ` ${email}`, env)).status);
      }
      expect(statuses).toEqual([202, 202, 202, 429, 429]);
    }
  });

  it('request, per IP: rotating addresses from one peer is capped; spoofed forwarding headers do not help', async () => {
    const env = from('203.0.113.71');
    const statuses: number[] = [];
    for (let i = 0; i < POLICIES.recoveryRequestPerIp.limit + 4; i++) {
      statuses.push(
        (await request(`rot${i}-${process.pid}@example.test`, env, {
          'X-Forwarded-For': `198.51.100.${i}`,
          'X-Real-IP': `198.51.100.${i}`,
          'CF-Connecting-IP': `198.51.100.${i}`,
        })).status,
      );
    }
    expect(statuses.filter((s) => s === 202)).toHaveLength(POLICIES.recoveryRequestPerIp.limit);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
    expect((await request('fresh@example.test', from('203.0.113.72'))).status).toBe(202);
  });

  it('request, behind a trusted proxy: the client entry of X-Forwarded-For is the bucket, left entries are ignored', async () => {
    const env = from('10.0.0.9', { TRUSTED_PROXY_HOPS: '1' });
    const statuses: number[] = [];
    for (let i = 0; i < POLICIES.recoveryRequestPerIp.limit + 2; i++) {
      statuses.push(
        (await request(`hop${i}-${process.pid}@example.test`, env, { 'X-Forwarded-For': `198.51.100.${i}, 203.0.113.73` })).status,
      );
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(2);
  });

  it('request, global ceiling: exhausted by many peers, then everyone gets 429 until the window passes', async () => {
    let now = 1_000_000_000_000;
    __resetRateLimitsForTests({ now: () => now });
    let ok = 0;
    for (let i = 0; i < POLICIES.recoveryRequestGlobal.limit + 3; i++) {
      const peer = `192.0.2.${(i % 250) + 1}`;
      // Fresh peer+address each time: only the global bucket can refuse.
      const res = await request(`g${i}-${process.pid}@example.test`, from(`${peer}`, { }), { });
      if (res.status === 202) ok++;
      if (i % 5 === 4) now += 1; // stay inside one window
      if (i % 9 === 8) await __settleRecoveryBackgroundForTests();
    }
    expect(ok).toBeLessThanOrEqual(POLICIES.recoveryRequestGlobal.limit + 1);
    expect(ok).toBeGreaterThanOrEqual(POLICIES.recoveryRequestGlobal.limit - 1);
    expect((await request('after@example.test', from('198.18.0.1'))).status).toBe(429);
    now += 2 * 60 * 60 * 1000;
    expect((await request('later@example.test', from('198.18.0.2'))).status).toBe(202);
  }, 60_000);

  it('confirm, per address: guesses are cut off at the budget for known and unknown addresses alike', async () => {
    const known = await account();
    const run = async (email: string, env: Env) => {
      const out: number[] = [];
      for (let i = 0; i < POLICIES.recoveryConfirmPerEmail.limit + 2; i++) out.push((await confirm(email, '000000', NEW_PASSWORD, env)).status);
      return out;
    };
    const a = await run(known.email, from('203.0.113.77'));
    const b = await run(`nobody-${process.pid}@example.test`, from('203.0.113.78'));
    expect(a).toEqual(b);
    expect(a.slice(-2)).toEqual([429, 429]);
    expect(a.filter((s) => s === 400)).toHaveLength(POLICIES.recoveryConfirmPerEmail.limit);
  });

  it('confirm, per IP', async () => {
    const env = from('203.0.113.75');
    const statuses: number[] = [];
    for (let i = 0; i < POLICIES.recoveryConfirmPerIp.limit + 2; i++) {
      statuses.push((await confirm(`x${i}-${process.pid}@example.test`, '000000', NEW_PASSWORD, env)).status);
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(2);
  });

  it('a 429 carries Retry-After and the generic rate_limited body, not account information', async () => {
    const env = from('203.0.113.76');
    const email = `rl-${process.pid}@example.test`;
    for (let i = 0; i < POLICIES.recoveryRequestPerEmail.limit; i++) await request(email, env);
    const res = await request(email, env);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(res.body).toMatchObject({ success: false, error: 'rate_limited' });
  });
});

describe('route table', () => {
  it('the recovery endpoints are the only unauthenticated /api/auth routes', () => {
    const unauth = app.routes
      .filter((r) => r.method !== 'ALL' && r.path.startsWith('/api/auth/recovery/'))
      .map((r) => `${r.method} ${r.path}`);
    expect([...new Set(unauth)].sort()).toEqual(['POST /api/auth/recovery/confirm', 'POST /api/auth/recovery/request']);
  });
});

// ---------------------------------------------------------------------------
// PWD-NOTIFY-01: the "your password was reset" security notice
// ---------------------------------------------------------------------------

describe('security notice after a successful recovery (PWD-NOTIFY-01)', () => {
  /** Mails to `email` that are not the one-time code. */
  const noticesTo = (email: string) => net.mails.filter((m) => m.to === email && !/\b\d{6}\b/.test(m.text));
  const noticeEvents = () => logLines.filter((l) => /notice_(sent|failed)/.test(l)).map((l) => JSON.parse(l) as Record<string, unknown>);

  it('sent once to the stored address after a successful recovery: what, when, what to do, no secret', async () => {
    const a = await account();
    const code = await issue(a.email);
    const password = 'unmistakable-Passphrase-5001';
    expect((await confirm(a.email, code, password)).status).toBe(200);

    expect(net.mails).toHaveLength(2); // the code, then exactly one notice
    const [notice] = noticesTo(a.email);
    expect(notice).toBeDefined();
    expect(notice!.text).toContain('Se restableció tu contraseña');
    expect(notice!.text).toMatch(/Cuándo: \d{1,2} de \w+ de 20\d\d, \d\d:\d\d UTC \(20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ\)\./);
    expect(notice!.text).toContain('con el código de recuperación enviado a esta dirección');
    expect(notice!.text).toContain('https://manudubo.github.io/tplan/recover.html');
    expect(notice!.text).toContain('Si no fuiste vos, actuá ahora:');
    // Recovery does not end other sessions of a verified account, so the mail does not claim it.
    expect(notice!.text).not.toMatch(/sesiones/);
    for (const secret of [code, password, SECRET, 'svc-token-abc', a.kcId]) expect(notice!.text).not.toContain(secret);
    expect(noticeEvents()).toEqual([
      expect.objectContaining({ event: 'recovery.notice_sent', user_id: a.userId, request_id: expect.any(String) }),
    ]);
    expect(logLines.join('\n')).not.toContain(a.email);
  });

  it('English when the browser asks for English', async () => {
    const a = await account();
    const code = await issue(a.email);
    const res = await call('/api/auth/recovery/confirm', { email: a.email, code, new_password: NEW_PASSWORD }, envBase, { 'Accept-Language': 'en-US,en;q=0.8' });
    await __settleSecurityNoticesForTests();
    expect(res.status).toBe(200);
    const [notice] = noticesTo(a.email);
    expect(notice!.text).toContain('Your password was reset');
    expect(notice!.text).toContain('If this was not you, act now:');
    expect(notice!.text).not.toContain('Se restableció');
  });

  it('is not sent when nothing changed: wrong code, unknown address, weak password, Keycloak failure, unresettable account', async () => {
    const a = await account();
    const code = await issue(a.email);
    expect((await confirm(a.email, wrong(code))).status).toBe(400);
    expect((await confirm(`ghost-${process.pid}@example.test`, code)).status).toBe(400);
    expect((await confirm(a.email, code, 'short')).status).toBe(422);
    kc.reset = '503';
    expect((await confirm(a.email, code)).status).toBe(503);
    kc.reset = '400';
    expect((await confirm(a.email, code)).status).toBe(422);
    kc.reset = 'ok';
    const orphan = await account(undefined, { kcUser: false });
    expect((await confirm(orphan.email, await issue(orphan.email))).body).toMatchObject({ error: 'recovery_unavailable' });
    expect(net.mails.filter((m) => !/\b\d{6}\b/.test(m.text))).toHaveLength(0);
    expect(noticeEvents()).toHaveLength(0);
  });

  it('exactly one notice per recovery: 5 parallel confirms with the right code give one reset and one mail', async () => {
    const a = await account();
    const code = await issue(a.email);
    const results = await Promise.all(Array.from({ length: 5 }, () => confirm(a.email, code)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(kc.passwordSets).toHaveLength(1);
    expect(noticesTo(a.email)).toHaveLength(1);
  });

  it('a mail outage at that moment never fails the recovery, and is logged without the address', async () => {
    const a = await account();
    const code = await issue(a.email);
    net.failMail = true;
    const res = await confirm(a.email, code);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(kc.passwordSets).toHaveLength(1);
    expect((await userRow(a.userId)).email_verified_at).not.toBeNull();
    expect(noticeEvents()).toEqual([expect.objectContaining({ event: 'recovery.notice_failed', user_id: a.userId })]);
    expect(logLines.join('\n')).not.toContain(a.email);
    // Retrying the spent code neither recovers again nor mails again.
    net.failMail = false;
    expect((await confirm(a.email, code)).status).toBe(400);
    expect(noticesTo(a.email)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// IDP-01 / M5: recovery never turns a passkey-only account into a password account
// ---------------------------------------------------------------------------

describe('IDP-01: a passkey-only account is recovered with a new passkey, not a password', () => {
  async function passkeyOnly() {
    const a = await account();
    await sql(dbUrl, `update users set email_verified_at = now() where id = $1`, [a.userId]);
    const user = kc.users.find((u) => u.id === a.kcId)!;
    user.emailVerified = true;
    user.credentials = [{ id: uuid(), type: 'webauthn-passwordless' }];
    return { ...a, user };
  }

  it('no password is set: Keycloak e-mails a 15-minute passkey enrolment link and every session ends', async () => {
    const a = await passkeyOnly();
    const code = await issue(a.email);
    const res = await confirm(a.email, code);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { next: 'passkey_email' } });
    expect(kc.passwordSets).toHaveLength(0);
    expect(kc.actionEmails).toEqual([{ id: a.kcId, actions: ['webauthn-register-passwordless'], lifespan: '900' }]);
    expect(kc.loggedOut).toEqual([a.kcId]);
    expect(a.user.credentials).toHaveLength(1); // the passkeys stay; nothing was deleted
    const [row] = await sql<{ tokens_valid_after: Date | null }>(dbUrl, 'select tokens_valid_after from users where id = $1', [a.userId]);
    expect(row!.tokens_valid_after).toBeInstanceOf(Date);
    // Keycloak's e-mail is the notice: no "your password was reset" mail, which would be false.
    expect(net.mails.filter((m) => m.to === a.email && !/\b\d{6}\b/.test(m.text))).toHaveLength(0);
    // The code is spent.
    expect((await confirm(a.email, code)).status).toBe(400);
  });

  it('the old behaviour stays one switch away (RECOVERY_PASSKEY_POLICY=password)', async () => {
    const a = await passkeyOnly();
    const code = await issue(a.email);
    const res = await confirm(a.email, code, NEW_PASSWORD, { ...envBase, RECOVERY_PASSKEY_POLICY: 'password' });
    expect(res.status).toBe(200);
    expect(kc.passwordSets.map((p) => p.id)).toEqual([a.kcId]);
    expect(kc.actionEmails).toHaveLength(0);
  });

  it.each(['500', '403', 'throw', 'garbage'] as const)('a credential list that cannot be read (%s) sets nothing and keeps the code', async (failure) => {
    const a = await passkeyOnly();
    kc.credentials = failure;
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(503);
    expect(kc.passwordSets).toHaveLength(0);
    expect(kc.actionEmails).toHaveLength(0);
    kc.credentials = 'ok';
    expect((await confirm(a.email, code)).status).toBe(200); // the failure was not the user's: the code was given back
    expect(kc.passwordSets).toHaveLength(0);
  });

  it.each(['500', '403', 'throw'] as const)('a failed enrolment e-mail (%s) sets no password and keeps the code', async (failure) => {
    const a = await passkeyOnly();
    kc.actionsEmail = failure;
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(503);
    expect(kc.passwordSets).toHaveLength(0);
    expect(kc.loggedOut).toHaveLength(0);
  });

  it('a never-verified (squatted) account still gets the password and loses the squatter passkey', async () => {
    const a = await account();
    const user = kc.users.find((u) => u.id === a.kcId)!;
    user.emailVerified = false;
    user.credentials = [{ id: uuid(), type: 'webauthn-passwordless' }];
    const code = await issue(a.email);
    expect((await confirm(a.email, code)).status).toBe(200);
    expect(kc.passwordSets.map((p) => p.id)).toEqual([a.kcId]);
    expect(kc.actionEmails).toHaveLength(0);
    expect(user.credentials).toHaveLength(0);
  });
});
