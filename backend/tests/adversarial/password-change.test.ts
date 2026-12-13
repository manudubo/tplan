/**
 * Adversarial: signed-in password change by e-mail code (PWD-OTP-01)
 * POST /api/auth/password-change/request and /confirm.
 *
 * Real app, real JWT verification, real Postgres and a real local SMTP server (the sink); only
 * Keycloak's token + Admin API are faked (a stateful fake that records every call).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetRateLimitsForTests,
  __setRateLimitingEnabledForTests,
} from '../../src/middleware/rate-limit';
import { __setSmtpTlsCaForTests } from '../../src/auth/otp-email';
import { hashOtp } from '../../src/auth/otp-core';
import { __settleSecurityNoticesForTests } from '../../src/auth/security-notice';
import { setMinLogLevel } from '../../src/observability/logger';
import { selfSignedCert, startSmtpSink, type SmtpSink } from '../../src/test-utils/smtp-sink';
import {
  client,
  createSigner,
  createTestDatabase,
  dropTestDatabase,
  installFakeNetwork,
  makeEnv,
  makeUser,
  sql,
  type Req,
  type Signer,
} from './harness';
import type { Env } from '../../src/types';

const SECRET = 's3cret-recovery-client-secret-0123456789';
const ADMIN_BASE = 'http://kc-internal.test:8080/auth';
const NEW_PASSWORD = 'correct horse battery staple';
const CREDS = { user: 'owner.travelmap@gmail.com', pass: 'abcd efgh ijkl mnop' };

let dbUrl: string;
let signer: Signer;
let sink: SmtpSink;
let kc: FakeKeycloak;
let env: Env;
let api: Req;
const logLines: string[] = [];

// ---------------------------------------------------------------------------
// Fake Keycloak (token + the Admin API calls this feature makes)
// ---------------------------------------------------------------------------

type Behaviour = 'ok' | '400' | '403' | '404' | '500' | '503' | 'throw';
interface KcSession {
  id: string;
}
interface FakeKeycloak {
  /** user id -> record */
  users: Map<string, { enabled: boolean; sessions: KcSession[] }>;
  token: Behaviour;
  find: Behaviour;
  reset: Behaviour;
  sessionList: Behaviour;
  calls: { method: string; url: string; body: string }[];
  passwordSets: { id: string; body: Record<string, unknown> }[];
  endedSessions: string[];
}

let idSeq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;
/** Keycloak session ids look like this (24 URL-safe characters), not like UUIDs. */
const sessionId = () => `sess${String(++idSeq).padStart(6, '0')}-aB_${'x'.repeat(11)}`;

function installKeycloak(): FakeKeycloak {
  const state: FakeKeycloak = {
    users: new Map(),
    token: 'ok',
    find: 'ok',
    reset: 'ok',
    sessionList: 'ok',
    calls: [],
    passwordSets: [],
    endedSessions: [],
  };
  const prior = globalThis.fetch;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const failing = (b: Behaviour): Response | null => {
    if (b === 'ok') return null;
    if (b === 'throw') throw new TypeError('fetch failed (fake keycloak down)');
    return json(Number(b), { error: 'x', secret_detail: 'do-not-leak' });
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const isToken = url.endsWith('/protocol/openid-connect/token');
    const isAdmin = url.includes('/admin/realms/');
    if (!isToken && !isAdmin) return prior(input as RequestInfo, init);
    const method = init.method ?? 'GET';
    state.calls.push({ method, url, body: String(init.body ?? '') });
    if (!url.startsWith(ADMIN_BASE)) return json(404, { error: 'wrong base' });
    if (isToken) return failing(state.token) ?? json(200, { access_token: 'svc-token-abc', token_type: 'Bearer' });
    if (new Headers(init.headers).get('authorization') !== 'Bearer svc-token-abc') return json(401, {});

    const m = /\/users\/([^/]+)(\/[a-z-]+)?$/.exec(url);
    const user = m && state.users.get(m[1]!);
    if (m && method === 'GET' && !m[2]) {
      return failing(state.find) ?? (user ? json(200, { id: m[1], enabled: user.enabled }) : json(404, {}));
    }
    if (m && method === 'PUT' && m[2] === '/reset-password') {
      const bad = failing(state.reset);
      if (bad) return bad;
      if (!user) return json(404, {});
      state.passwordSets.push({ id: m[1]!, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(null, { status: 204 });
    }
    if (m && method === 'GET' && m[2] === '/sessions') {
      return failing(state.sessionList) ?? json(200, user?.sessions ?? []);
    }
    const s = /\/sessions\/([^/]+)$/.exec(url);
    if (s && method === 'DELETE') {
      state.endedSessions.push(s[1]!);
      for (const u of state.users.values()) u.sessions = u.sessions.filter((x) => x.id !== s[1]);
      return new Response(null, { status: 204 });
    }
    return json(404, {});
  });
  return state;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Account {
  sub: string;
  sid: string;
  email: string;
  token: string;
  userId: number;
  otherSessions: string[];
}

/** A signed-in account with a Keycloak user (id = sub), the caller's session and two other sessions. */
async function account(
  opts: { claims?: Record<string, unknown>; withSid?: boolean; inKeycloak?: boolean } = {},
): Promise<Account> {
  const sub = uuid();
  const sid = sessionId();
  const claims = { sub, ...(opts.withSid === false ? {} : { sid }), ...opts.claims };
  const u = await makeUser(signer, claims);
  const email = (claims['email'] as string | undefined) ?? u.email;
  const otherSessions = [sessionId(), sessionId()];
  if (opts.inKeycloak !== false) {
    kc.users.set(sub, { enabled: true, sessions: [{ id: sid }, ...otherSessions.map((id) => ({ id }))] });
  }
  // Provision the app row the way a first request would.
  expect([200, 201]).toContain((await api('GET', '/api/users/me', { token: u.token })).status);
  const [row] = await sql<{ id: number }>(dbUrl, `select id from users where keycloak_id = $1`, [sub]);
  return { sub, sid, email, token: u.token, userId: row!.id, otherSessions };
}

const request = (a: Pick<Account, 'token'>) => api('POST', '/api/auth/password-change/request', { token: a.token });
/** The "password was changed" notice is sent in the background: wait for it so the sink is stable. */
const confirm = async (a: Pick<Account, 'token'>, code: string, new_password = NEW_PASSWORD, headers: Record<string, string> = {}) => {
  const res = await api('POST', '/api/auth/password-change/confirm', { token: a.token, body: { code, new_password }, headers });
  await __settleSecurityNoticesForTests();
  return res;
};

/** Decoded text of an SMTP message: the mailer sends multipart/alternative, parts base64 or plain. */
function textOf(data: string): string {
  const decoded = data.replace(/\r\n/g, '\n');
  const out: string[] = [decoded];
  for (const m of decoded.matchAll(/Content-Transfer-Encoding: base64\n(?:[^\n]+\n)*?\n([A-Za-z0-9+/=\n]+)/gi)) {
    out.push(Buffer.from(m[1]!.replace(/\n/g, ''), 'base64').toString('utf8'));
  }
  return out.join('\n----\n');
}
/** Decoded Subject header (the mailer RFC 2047-encodes it). */
function subjectOf(data: string): string {
  const raw = /^Subject: (.*(?:\r\n[ \t].*)*)/m.exec(data)?.[1]?.replace(/\r\n[ \t]/g, '') ?? '';
  return raw.replace(/=\?UTF-8\?B\?([^?]*)\?=\s*/gi, (_m, b: string) => Buffer.from(b, 'base64').toString('utf8'));
}
/** MAIL-02 convention: the code is alone on its own line. Matching only such a line keeps the raw headers out:
 * the To: address carries the test process id, which on a long-lived runner is itself six digits. */
const codeOf = (message: SmtpSink['messages'][number] | undefined): string | undefined =>
  message ? /^(\d{6})$/m.exec(textOf(message.data))?.[1] : undefined;

async function issue(a: Account): Promise<string> {
  const before = sink.messages.length;
  const res = await request(a);
  expect(res.status, res.text).toBe(201);
  expect(sink.messages.length).toBe(before + 1);
  const code = codeOf(sink.messages.at(-1));
  expect(code).toMatch(/^\d{6}$/);
  return code!;
}
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const kcPaths = () => kc.calls.map((c) => `${c.method} ${c.url.replace(ADMIN_BASE, '')}`);

const otpRows = (userId: number) =>
  sql<{ purpose: string; attempts: number; used_at: Date | null; expires_at: Date }>(
    dbUrl,
    `select purpose, attempts, used_at, expires_at from email_otp_codes where user_id = $1 order by id`,
    [userId],
  );

function smtpEnv(extra: Record<string, string> = {}): Env {
  return makeEnv(dbUrl, {
    ENVIRONMENT: 'production',
    EMAIL_PROVIDER: 'smtp',
    SMTP_HOST: 'localhost',
    SMTP_PORT: String(sink.port),
    SMTP_SECURE: 'starttls',
    SMTP_USER: CREDS.user,
    SMTP_PASS: CREDS.pass,
    EMAIL_FROM: `TravelMap <${CREDS.user}>`,
    KEYCLOAK_RECOVERY_CLIENT_SECRET: SECRET,
    KEYCLOAK_ADMIN_URL: ADMIN_BASE,
    ...extra,
  });
}

beforeAll(async () => {
  dbUrl = await createTestDatabase('pwchange');
  signer = await createSigner();
  __setSmtpTlsCaForTests(selfSignedCert().cert);
}, 60_000);
afterAll(async () => {
  __setSmtpTlsCaForTests(undefined);
  await dropTestDatabase(dbUrl);
});
beforeEach(async () => {
  sink = await startSmtpSink({ mode: 'starttls', auth: CREDS });
  installFakeNetwork([signer]);
  kc = installKeycloak();
  env = smtpEnv();
  api = client(env);
  logLines.length = 0;
  setMinLogLevel('debug');
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(async () => {
  await __settleSecurityNoticesForTests();
  await sink.close();
  __setRateLimitingEnabledForTests(false);
  setMinLogLevel(process.env.TEST_LOG_LEVEL ?? 'warn');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// request
// ---------------------------------------------------------------------------

describe('POST /api/auth/password-change/request', () => {
  it('201: mails a purpose=password_change code to the TOKEN address only and masks it in the answer', async () => {
    const a = await account({ claims: { email: 'alice.example@example.test' } });
    const res = await request(a);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, data: { sent_to: 'a***@example.test' } });
    expect(res.headers.get('cache-control')).toBe('no-store');

    expect(sink.messages).toHaveLength(1);
    expect(sink.messages[0]!.rcpt).toEqual(['<alice.example@example.test>']);
    const subject = subjectOf(sink.messages[0]!.data);
    expect(subject).toMatch(/password change code|código para cambiar la contraseña/);
    expect(subject).toMatch(/^\d{6} /); // the subject leads with the code (Gmail "Copy code")
    expect(codeOf(sink.messages[0])).toMatch(/^\d{6}$/);

    const rows = await otpRows(a.userId);
    expect(rows.map((r) => r.purpose)).toEqual(['password_change']);
    expect(kc.calls).toHaveLength(0); // asking for a code touches nothing in Keycloak
  });

  it('a second request while one is pending: 429 otp_pending with retryAfter and the masked address, no new mail', async () => {
    const a = await account();
    await issue(a);
    const again = await request(a);
    expect(again.status).toBe(429);
    expect(again.body).toMatchObject({ success: false, error: 'otp_pending', sent_to: expect.stringMatching(/^.\*\*\*@example\.test$/) });
    expect(again.body.retryAfter).toBeGreaterThan(0);
    expect(again.body.retryAfter).toBeLessThanOrEqual(60); // V4-06: a code younger than 60 s blocks a new one, no longer until it expires
    expect(sink.messages).toHaveLength(1);
  });

  it('the hourly cap (5 codes) survives burning them: 429 otp_rate_limited', async () => {
    const a = await account();
    for (let i = 0; i < 5; i++) {
      await sql(
        dbUrl,
        `insert into email_otp_codes (user_id, code_hash, purpose, expires_at, created_at, used_at)
         values ($1, 'h', 'password_change', now() - interval '1 minute', now() - make_interval(mins => $2), now())`,
        [a.userId, 5 + i * 5],
      );
    }
    const res = await request(a);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: 'otp_rate_limited' });
    expect(sink.messages).toHaveLength(0);
  });

  it('is independent of the other flows: a pending login code does not block it, and vice versa', async () => {
    const a = await account();
    expect((await api('POST', '/api/auth/otp-request', { token: a.token })).status).toBe(201);
    expect((await request(a)).status).toBe(201);
    expect((await otpRows(a.userId)).map((r) => r.purpose).sort()).toEqual(['login', 'password_change']);
  });

  it('401 without a token, nothing mailed; never cacheable', async () => {
    const res = await api('POST', '/api/auth/password-change/request');
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(sink.messages).toHaveLength(0);
  });

  it('token without an e-mail: 422 no_email; unverified e-mail (gate off): 422 email_not_verified; nothing mailed', async () => {
    const noEmail = await account({ claims: { email: undefined } });
    const r1 = await request(noEmail);
    expect([r1.status, r1.body.error]).toEqual([422, 'no_email']);

    api = client(smtpEnv({ REQUIRE_VERIFIED_EMAIL: 'false' }));
    const unverified = await account({ claims: { email_verified: false } });
    const r2 = await request(unverified);
    expect([r2.status, r2.body.error]).toEqual([422, 'email_not_verified']);
    expect(sink.messages).toHaveLength(0);
    expect(await otpRows(unverified.userId)).toHaveLength(0);
  });

  it('unverified e-mail with the gate on: 403 email_not_verified from the global gate', async () => {
    api = client(smtpEnv({ REQUIRE_VERIFIED_EMAIL: 'true' }));
    const u = await makeUser(signer, { email_verified: false });
    for (const path of ['request', 'confirm']) {
      const res = await api('POST', `/api/auth/password-change/${path}`, { token: u.token, body: { code: '123456', new_password: NEW_PASSWORD } });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ success: false, error: 'email_not_verified', code: 'email_not_verified' });
    }
    expect(sink.messages).toHaveLength(0);
  });

  it('a verified app row counts even if the token says unverified (sign-up OTP path)', async () => {
    api = client(smtpEnv({ REQUIRE_VERIFIED_EMAIL: 'false' }));
    const a = await account({ claims: { email_verified: false } });
    await sql(dbUrl, `update users set email_verified_at = now() where id = $1`, [a.userId]);
    expect((await request(a)).status).toBe(201);
  });

  it('password change not configured (no client secret): 503 and no mail is sent for a code that could not be used', async () => {
    api = client(makeEnv(dbUrl, { ...envOverridesWithoutSecret() }));
    const a = await account();
    const res = await request(a);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, error: 'try_again_later', code: 'service_unavailable' });
    expect(sink.messages).toHaveLength(0);
  });

  it('mail transport failure: generic 500 and the code is retired, so a retry is not blocked', async () => {
    const a = await account();
    await sink.close();
    const res = await request(a);
    expect(res.status).toBe(500);
    expect((await otpRows(a.userId))[0]!.used_at).not.toBeNull();
    sink = await startSmtpSink({ mode: 'starttls', auth: CREDS });
    api = client(smtpEnv());
    expect((await request(a)).status).toBe(201);
  });
});

function envOverridesWithoutSecret(): Record<string, string> {
  return {
    ENVIRONMENT: 'production',
    EMAIL_PROVIDER: 'smtp',
    SMTP_HOST: 'localhost',
    SMTP_PORT: String(sink.port),
    SMTP_SECURE: 'starttls',
    SMTP_USER: CREDS.user,
    SMTP_PASS: CREDS.pass,
    EMAIL_FROM: `TravelMap <${CREDS.user}>`,
  };
}

// ---------------------------------------------------------------------------
// confirm
// ---------------------------------------------------------------------------

describe('POST /api/auth/password-change/confirm', () => {
  it('happy path: sets the password by the token subject, ends only the OTHER sessions, spends the code', async () => {
    const a = await account();
    const code = await issue(a);
    const res = await confirm(a, code);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(res.headers.get('cache-control')).toBe('no-store');

    expect(kcPaths()).toEqual([
      'POST /realms/japan-trip/protocol/openid-connect/token',
      `GET /admin/realms/japan-trip/users/${a.sub}`,
      `PUT /admin/realms/japan-trip/users/${a.sub}/reset-password`,
      `GET /admin/realms/japan-trip/users/${a.sub}/sessions`,
      ...a.otherSessions.map((id) => `DELETE /admin/realms/japan-trip/sessions/${id}`),
    ]);
    expect(Object.fromEntries(new URLSearchParams(kc.calls[0]!.body))).toEqual({
      grant_type: 'client_credentials',
      client_id: 'travelmap-recovery',
      client_secret: SECRET,
    });
    expect(kc.passwordSets).toEqual([{ id: a.sub, body: { type: 'password', value: NEW_PASSWORD, temporary: false } }]);
    expect(kc.endedSessions).toEqual(a.otherSessions);
    expect(kc.users.get(a.sub)!.sessions.map((s) => s.id)).toEqual([a.sid]); // the caller stays signed in

    const rows = await otpRows(a.userId);
    expect(rows[0]!.used_at).not.toBeNull();
  });

  it('a spent code cannot be used again: 400 otp_not_found and Keycloak is not touched', async () => {
    const a = await account();
    const code = await issue(a);
    expect((await confirm(a, code)).status).toBe(200);
    const before = kc.calls.length;
    const again = await confirm(a, code, 'another long passphrase 123');
    expect([again.status, again.body.error]).toEqual([400, 'otp_not_found']);
    expect(kc.calls.length).toBe(before);
    expect(kc.passwordSets).toHaveLength(1);
  });

  it('wrong code: 400 invalid_code, attempts counted; the fifth wrong guess is allowed, the sixth burns the code (429 max_attempts) and even the right one then fails', async () => {
    const a = await account();
    const code = await issue(a);
    for (let i = 0; i < 5; i++) {
      const r = await confirm(a, wrong(code));
      expect([r.status, r.body.error], `guess ${i + 1}`).toEqual([400, 'invalid_code']);
    }
    expect((await otpRows(a.userId))[0]!.attempts).toBe(5);
    const burned = await confirm(a, wrong(code));
    expect([burned.status, burned.body.error]).toEqual([429, 'max_attempts']);
    const right = await confirm(a, code);
    expect([right.status, right.body.error]).toEqual([400, 'otp_not_found']);
    expect(kc.calls).toHaveLength(0);
  });

  it('expired code: 400 otp_not_found, nothing changed in Keycloak', async () => {
    const a = await account();
    const code = await issue(a);
    await sql(dbUrl, `update email_otp_codes set expires_at = now() - interval '1 second' where user_id = $1`, [a.userId]);
    const res = await confirm(a, code);
    expect([res.status, res.body.error]).toEqual([400, 'otp_not_found']);
    expect(kc.calls).toHaveLength(0);
  });

  it('no code was ever requested: 400 otp_not_found', async () => {
    const a = await account();
    const res = await confirm(a, '123456');
    expect([res.status, res.body.error]).toEqual([400, 'otp_not_found']);
    expect(kc.calls).toHaveLength(0);
  });

  it("another user's token cannot confirm with the owner's code, and does not burn it", async () => {
    const owner = await account();
    const intruder = await account();
    const code = await issue(owner);
    const res = await confirm(intruder, code);
    expect([res.status, res.body.error]).toEqual([400, 'otp_not_found']);
    // The intruder with their OWN pending code but the owner's digits: a wrong guess, not a success.
    const own = await issue(intruder);
    const guess = await confirm(intruder, code === own ? wrong(own) : code);
    expect([guess.status, guess.body.error]).toEqual([400, 'invalid_code']);
    expect(kc.passwordSets).toHaveLength(0);
    // The owner's code is intact and works for the owner.
    expect((await otpRows(owner.userId))[0]).toMatchObject({ attempts: 0, used_at: null });
    expect((await confirm(owner, code)).status).toBe(200);
    expect(kc.passwordSets.map((p) => p.id)).toEqual([owner.sub]);
  });

  it('codes of other purposes never confirm a password change (login, recovery, e-mail verification)', async () => {
    const a = await account();
    expect((await api('POST', '/api/auth/otp-request', { token: a.token })).status).toBe(201);
    const loginCode = codeOf(sink.messages.at(-1))!;
    for (const purpose of ['recovery', 'email_verify']) {
      await sql(
        dbUrl,
        `insert into email_otp_codes (user_id, code_hash, purpose, expires_at) values ($1, $2, $3, now() + interval '10 minutes')`,
        [a.userId, await hashOtp('654321', env.OTP_SECRET), purpose],
      );
    }
    for (const code of [loginCode, '654321']) {
      const res = await confirm(a, code);
      expect([res.status, res.body.error], code).toEqual([400, 'otp_not_found']);
    }
    expect(kc.calls).toHaveLength(0);
  });

  it('weak password: 422 with the reason BEFORE the code is checked (no attempt burned, code still usable), Keycloak untouched', async () => {
    const a = await account({ claims: { email: 'someone.long@example.test' } });
    const code = await issue(a);
    const cases: [string, string][] = [
      ['short', 'too_short'],
      ['            ', 'blank'],
      ['someone.long@example.test', 'matches_email'],
      ['x'.repeat(129), 'too_long'],
      ['nul\u0000byte-password-long', 'contains_nul'],
    ];
    for (const [pw, reason] of cases) {
      const res = await confirm(a, code, pw);
      expect([res.status, res.body.error, res.body.reason], reason).toEqual([422, 'weak_password', reason]);
    }
    expect(kc.calls).toHaveLength(0);
    expect((await otpRows(a.userId))[0]).toMatchObject({ attempts: 0, used_at: null });
    expect((await confirm(a, code)).status).toBe(200);
  });

  it('refuses malformed bodies with 422 validation_error (non-digit code, missing field, non-string password)', async () => {
    const a = await account();
    await issue(a);
    for (const body of [{}, { code: '12345', new_password: NEW_PASSWORD }, { code: 'abcdef', new_password: NEW_PASSWORD }, { code: '123456' }, { code: '123456', new_password: 5 }, { code: 123456, new_password: NEW_PASSWORD }]) {
      const res = await api('POST', '/api/auth/password-change/confirm', { token: a.token, body });
      expect(res.status, JSON.stringify(body)).toBe(422);
    }
    expect(kc.calls).toHaveLength(0);
    expect((await otpRows(a.userId))[0]!.attempts).toBe(0);
  });

  it('concurrent confirms with the right code: exactly one succeeds, the password is set once', async () => {
    const a = await account();
    const code = await issue(a);
    const results = await Promise.all(Array.from({ length: 4 }, () => confirm(a, code)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    // A loser either read the code after the winner claimed it (otp_not_found) or lost the
    // atomic attempt reservation against the claim (max_attempts: "no guess allowed").
    for (const r of results.filter((x) => x.status !== 200)) expect(['otp_not_found', 'max_attempts']).toContain(r.body.error);
    expect(kc.passwordSets).toHaveLength(1);
  });

  it('concurrent wrong guesses cannot exceed 5 evaluated attempts', async () => {
    const a = await account();
    const code = await issue(a);
    const results = await Promise.all(Array.from({ length: 12 }, () => confirm(a, wrong(code))));
    expect(results.filter((r) => r.body.error === 'invalid_code')).toHaveLength(5);
    expect((await otpRows(a.userId))[0]!.attempts).toBe(5);
    expect((await confirm(a, code)).status).toBe(400);
  });

  it('passkey-only account (no password yet) can set its first password this way', async () => {
    const a = await account();
    // The fake user has no credentials at all, like a passkey-only account: nothing in the flow looks.
    const res = await confirm(a, await issue(a));
    expect(res.status).toBe(200);
    expect(kc.passwordSets).toHaveLength(1);
  });

  it('Keycloak down: 503 try_again_later and the code is GIVEN BACK, so a retry works', async () => {
    const a = await account();
    const code = await issue(a);
    kc.token = '503';
    const down = await confirm(a, code);
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ success: false, error: 'try_again_later', code: 'service_unavailable' });
    expect((await otpRows(a.userId))[0]!.used_at).toBeNull();
    kc.token = 'ok';
    expect((await confirm(a, code)).status).toBe(200);
  });

  it('Keycloak network error mid-way: same 503 and the code is given back', async () => {
    const a = await account();
    const code = await issue(a);
    kc.reset = 'throw';
    expect((await confirm(a, code)).status).toBe(503);
    expect((await otpRows(a.userId))[0]!.used_at).toBeNull();
    kc.reset = 'ok';
    expect((await confirm(a, code)).status).toBe(200);
  });

  it("Keycloak's own policy refuses the password: 422 weak_password reason=rejected, code given back", async () => {
    const a = await account();
    const code = await issue(a);
    kc.reset = '400';
    const res = await confirm(a, code);
    expect([res.status, res.body.error, res.body.reason]).toEqual([422, 'weak_password', 'rejected']);
    expect(JSON.stringify(res.body)).not.toContain('do-not-leak');
    kc.reset = 'ok';
    expect((await confirm(a, code, 'a different but long passphrase 9')).status).toBe(200);
  });

  it('no Keycloak user behind the token (or disabled): 422 password_change_unavailable, code stays spent', async () => {
    const gone = await account({ inKeycloak: false });
    const r1 = await confirm(gone, await issue(gone));
    expect([r1.status, r1.body.error]).toEqual([422, 'password_change_unavailable']);
    expect((await otpRows(gone.userId))[0]!.used_at).not.toBeNull();

    const disabled = await account();
    kc.users.get(disabled.sub)!.enabled = false;
    const r2 = await confirm(disabled, await issue(disabled));
    expect([r2.status, r2.body.error]).toEqual([422, 'password_change_unavailable']);
    expect(kc.passwordSets).toHaveLength(0);
  });

  it('a Keycloak that answers with someone else\'s id is not trusted: nothing is set', async () => {
    const a = await account();
    const code = await issue(a);
    // Id in the answer differs from the one asked for.
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith(`/users/${a.sub}`)) return new Response(JSON.stringify({ id: uuid(), enabled: true }), { status: 200 });
      return real(input as RequestInfo, init);
    });
    const res = await confirm(a, code);
    expect(res.status).toBe(422);
    expect(kc.passwordSets).toHaveLength(0);
  });

  it('session clean-up is best effort: a failing session list still returns 200, and a token without sid ends nothing', async () => {
    const a = await account();
    kc.sessionList = '500';
    expect((await confirm(a, await issue(a))).status).toBe(200);
    expect(kc.endedSessions).toHaveLength(0);

    const noSid = await account({ withSid: false });
    expect((await confirm(noSid, await issue(noSid))).status).toBe(200);
    expect(kc.endedSessions).toHaveLength(0);
    expect(kc.calls.some((c) => c.url.includes(`${noSid.sub}/sessions`))).toBe(false);
  });

  it('subject that is not a Keycloak id (no UUID): 422 unavailable without any Keycloak user call', async () => {
    const u = await makeUser(signer); // sub = kc-<pid>-... (not a UUID)
    const code = await (async () => {
      expect([200, 201]).toContain((await api('GET', '/api/users/me', { token: u.token })).status);
      expect((await request(u)).status).toBe(201);
      return codeOf(sink.messages.at(-1))!;
    })();
    const res = await confirm(u, code);
    expect([res.status, res.body.error]).toEqual([422, 'password_change_unavailable']);
    expect(kc.calls.every((c) => !c.url.includes('/users/'))).toBe(true);
  });

  it('not configured: 503 for confirm too, code untouched', async () => {
    const a = await account();
    const code = await issue(a);
    api = client(makeEnv(dbUrl, envOverridesWithoutSecret()));
    const res = await confirm(a, code);
    expect(res.status).toBe(503);
    expect((await otpRows(a.userId))[0]).toMatchObject({ attempts: 0, used_at: null });
  });
});

// ---------------------------------------------------------------------------
// rate limits
// ---------------------------------------------------------------------------

describe('rate limits', () => {
  it('request: 5 per hour per user, then 429 rate_limited with Retry-After (other users unaffected)', async () => {
    const a = await account();
    const b = await account();
    __resetRateLimitsForTests();
    __setRateLimitingEnabledForTests(true);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await request(a)).status);
    expect(statuses.slice(0, 5)).toEqual([201, 429, 429, 429, 429]); // pending-code answers still count
    expect(statuses[5]).toBe(429);
    const limited = await request(a);
    expect(limited.body).toMatchObject({ success: false, error: 'rate_limited' });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await request(b)).status).toBe(201);
  });

  it('confirm: 10 per 15 minutes per user, counted even for wrong guesses', async () => {
    const a = await account();
    await issue(a);
    __resetRateLimitsForTests();
    __setRateLimitingEnabledForTests(true);
    const out: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await confirm(a, '000000');
      out.push(String(r.body.error));
    }
    expect(out.slice(-2)).toEqual(['rate_limited', 'rate_limited']);
    expect(out.filter((e) => e === 'rate_limited').length).toBe(2);
  });

  it('per IP: the flood is refused before authentication (the 21st unauthenticated call is already 429)', async () => {
    __resetRateLimitsForTests();
    __setRateLimitingEnabledForTests(true);
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await api('POST', '/api/auth/password-change/request')).status);
    expect(codes.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(codes[20]).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// hygiene
// ---------------------------------------------------------------------------

describe('audit log and secrets', () => {
  it('logs requested/completed/rejected/failed events without values: no code, password, e-mail, token or client secret', async () => {
    const a = await account({ claims: { email: 'private.person@example.test' } });
    const code = await issue(a);
    await confirm(a, 'x'); // validation error (no event)
    await confirm(a, wrong(code)); // rejected invalid_code
    await confirm(a, code, 'short'); // rejected weak_password
    kc.reset = '503';
    await confirm(a, code); // failed unavailable
    kc.reset = 'ok';
    const password = 'unmistakable-Passphrase-4711';
    expect((await confirm(a, code, password)).status).toBe(200);

    const all = logLines.join('\n');
    expect(all).toContain('password_change.requested');
    expect(all).toContain('password_change.rejected');
    expect(all).toContain('password_change.failed');
    expect(all).toContain('password_change.completed');
    for (const secret of [code, password, 'private.person@example.test', a.token, SECRET, 'svc-token-abc', CREDS.pass]) {
      expect(all, `log must not contain ${secret.slice(0, 6)}…`).not.toContain(secret);
    }
    expect(all).not.toContain('do-not-leak');
    const completed = logLines.find((l) => l.includes('password_change.completed'))!;
    expect(JSON.parse(completed)).toMatchObject({ event: 'password_change.completed', other_sessions_ended: 2 });
  });

  it('the new password never appears in any response body or header', async () => {
    const a = await account();
    const code = await issue(a);
    const password = 'unmistakable-Passphrase-4712';
    const res = await confirm(a, code, password);
    expect(res.text).not.toContain(password);
    expect([...res.headers.values()].join('\n')).not.toContain(password);
  });
});

// ---------------------------------------------------------------------------
// PWD-NOTIFY-01: the "your password was changed" security notice
// ---------------------------------------------------------------------------

describe('security notice after a successful change (PWD-NOTIFY-01)', () => {
  /** Messages that are not the one-time code (the sink also holds the codes). */
  // V4-06: the code mails say "code" / "código" in the subject; the notice does not.
  const notices = () => sink.messages.filter((m) => !/c[oó]digo|code/i.test(subjectOf(m.data)));
  const noticeEvents = () => logLines.filter((l) => /notice_(sent|failed)/.test(l)).map((l) => JSON.parse(l) as Record<string, unknown>);

  it('sent once, to the token address, in Spanish by default, with what/when/what-to-do and no secret', async () => {
    const a = await account({ claims: { email: 'notice.person@example.test' } });
    const code = await issue(a);
    const password = 'unmistakable-Passphrase-4713';
    const before = Date.now();
    expect((await confirm(a, code, password)).status).toBe(200);

    expect(sink.messages).toHaveLength(2); // the code, then exactly one notice
    const mail = notices()[0]!;
    expect(mail.rcpt).toEqual(['<notice.person@example.test>']);
    expect(subjectOf(mail.data)).toBe('Cambió la contraseña de tu cuenta de TPlan');
    const text = textOf(mail.data);
    expect(text).toContain('Se cambió tu contraseña');
    expect(text).toMatch(/Cuándo: \d{1,2} de \w+ de 20\d\d, \d\d:\d\d UTC \(20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ\)\./);
    const stamp = /\((20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ)\)/.exec(text)![1]!;
    expect(Date.parse(stamp)).toBeGreaterThanOrEqual(before - 2000);
    expect(Date.parse(stamp)).toBeLessThanOrEqual(Date.now() + 2000);
    expect(text).toContain('Se cerraron todas tus otras sesiones');
    expect(text).toContain('Si no fuiste vos, actuá ahora:');
    expect(text).toContain('https://manudubo.github.io/tplan/recover.html');
    expect(text).toContain('Recuperar mi cuenta');
    expect(kc.endedSessions).toHaveLength(2);
    // The branded HTML part rides along (multipart/alternative).
    expect(mail.data).toMatch(/Content-Type: text\/html/i);

    // Nothing sensitive is in the message, in any part.
    // (the To: header names the recipient, as it must; the body must not)
    const everything = textOf(mail.data.slice(mail.data.search(/\r?\n\r?\n/)));
    for (const secret of [code, password, a.token, a.sub, a.sid, SECRET, 'svc-token-abc', CREDS.pass, 'notice.person']) {
      expect(everything, `notice must not contain ${secret.slice(0, 6)}…`).not.toContain(secret);
    }
    expect(subjectOf(mail.data)).not.toMatch(/\d/);

    // Audit trail in the style of the other events: ids only.
    expect(noticeEvents()).toEqual([
      expect.objectContaining({ event: 'password_change.notice_sent', user_id: a.userId, request_id: expect.any(String) }),
    ]);
    expect(logLines.join('\n')).not.toContain('notice.person');
  });

  it('English when the browser asks for English', async () => {
    const a = await account();
    const code = await issue(a);
    expect((await confirm(a, code, NEW_PASSWORD, { 'Accept-Language': 'en-GB,en;q=0.9' })).status).toBe(200);
    const mail = notices()[0]!;
    expect(subjectOf(mail.data)).toBe('Your TPlan password was changed');
    const text = textOf(mail.data);
    expect(text).toContain('Your password was changed');
    expect(text).toMatch(/When: \d{1,2} \w+ 20\d\d, \d\d:\d\d UTC \(/);
    expect(text).toContain('All your other sessions were signed out');
    expect(text).toContain('If this was not you, act now:');
    expect(text).not.toContain('Se cambió');
  });

  it('says it could not confirm the sessions when they could not be ended (token without sid, list failure)', async () => {
    const noSid = await account({ withSid: false });
    expect((await confirm(noSid, await issue(noSid))).status).toBe(200);
    expect(textOf(notices().at(-1)!.data)).toContain('No pudimos confirmar que se cerraran tus otras sesiones');
    expect(textOf(notices().at(-1)!.data)).not.toContain('Se cerraron todas');

    const a = await account();
    kc.sessionList = '500';
    expect((await confirm(a, await issue(a))).status).toBe(200);
    expect(textOf(notices().at(-1)!.data)).toContain('No pudimos confirmar');
  });

  it('is not sent when the change did not happen: wrong code, weak password, locked-out code, Keycloak down, unknown Keycloak user', async () => {
    const a = await account();
    const code = await issue(a);
    expect((await confirm(a, wrong(code))).status).toBe(400); // wrong code
    expect((await confirm(a, code, 'short')).status).toBe(422); // weak password
    kc.reset = '503';
    expect((await confirm(a, code)).status).toBe(503); // Keycloak down (the code is given back)
    kc.reset = '400';
    expect((await confirm(a, code)).status).toBe(422); // Keycloak rejects the password
    kc.reset = 'ok';
    expect(sink.messages).toHaveLength(1); // still only the code

    const ghost = await account({ inKeycloak: false });
    expect((await confirm(ghost, await issue(ghost))).status).toBe(422); // no Keycloak user
    for (let i = 0; i < 5; i++) await confirm(a, wrong(code)); // burn the attempts
    expect(notices()).toHaveLength(0);
    expect(noticeEvents()).toHaveLength(0);

    // ...and the first success afterwards still sends exactly one.
    const fresh = await account();
    expect((await confirm(fresh, await issue(fresh))).status).toBe(200);
    expect(notices()).toHaveLength(1);
  });

  it('exactly one notice per change: 5 parallel confirms with the right code give one change and one mail', async () => {
    const a = await account();
    const code = await issue(a);
    const results = await Promise.all(Array.from({ length: 5 }, () => confirm(a, code)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(kc.passwordSets).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    expect(noticeEvents()).toHaveLength(1);
  });

  it('cannot be used to spam an address: every notice needs its own code, and codes are capped (pending + 5/hour)', async () => {
    const a = await account();
    const first = await issue(a);
    expect((await confirm(a, first)).status).toBe(200);
    expect(notices()).toHaveLength(1);
    // The spent code buys nothing more.
    expect((await confirm(a, first)).status).toBe(400);
    expect(notices()).toHaveLength(1);
    // A second change needs a second code, which the OTP flow only issues within its hourly cap.
    expect((await confirm(a, await issue(a))).status).toBe(200);
    expect(notices()).toHaveLength(2);
    // Mail volume to the address is bounded by codes: at the hourly cap no code, hence no notice.
    for (let i = 0; i < 3; i++) {
      await sql(
        dbUrl,
        `insert into email_otp_codes (user_id, code_hash, purpose, expires_at, created_at, used_at)
         values ($1, 'h', 'password_change', now() - interval '1 minute', now() - make_interval(mins => $2), now())`,
        [a.userId, 5 + i * 5],
      );
    }
    expect((await request(a)).status).toBe(429);
    expect(notices()).toHaveLength(2);
    expect(sink.messages).toHaveLength(4); // 2 codes + 2 notices, nothing else
  });

  it('a delivery failure never fails or changes the answer, and is logged without the address', async () => {
    const a = await account({ claims: { email: 'down.person@example.test' } });
    const code = await issue(a);
    api = client(smtpEnv({ SMTP_PORT: '1' })); // nothing listens: connection refused
    const res = await confirm(a, code);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(kc.passwordSets).toHaveLength(1);
    expect(notices()).toHaveLength(0);
    expect(noticeEvents()).toEqual([
      expect.objectContaining({ event: 'password_change.notice_failed', user_id: a.userId, error: expect.objectContaining({ name: 'SmtpError' }) }),
    ]);
    const all = logLines.join('\n');
    expect(all).not.toContain('down.person');
    expect(all).not.toContain(CREDS.pass);
  });

  it('a mail that is refused or misconfigured at that moment changes nothing either', async () => {
    const a = await account();
    const code = await issue(a);
    api = client(smtpEnv({ SMTP_HOST: '' })); // EMAIL_PROVIDER=smtp without a host: configuration error
    expect((await confirm(a, code)).status).toBe(200);
    expect(noticeEvents()).toEqual([expect.objectContaining({ event: 'password_change.notice_failed' })]);

    api = client(smtpEnv());
    const b = await account();
    const codeB = await issue(b);
    await sink.close();
    sink = await startSmtpSink({ mode: 'starttls', auth: CREDS, rcptCode: 550 });
    api = client(smtpEnv());
    expect((await confirm(b, codeB)).status).toBe(200);
    expect(noticeEvents().map((e) => e['event'])).toEqual(['password_change.notice_failed', 'password_change.notice_failed']);
  });

  it('the network and device are shown only when a proxy chain is configured, masked, and never stored', async () => {
    const ua = 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0 (secret-token-in-ua)';
    // No proxy declared: the forwarding header is not trusted and the peer would be the proxy, so no network at all.
    let a = await account();
    expect((await confirm(a, await issue(a), NEW_PASSWORD, { 'X-Forwarded-For': '203.0.113.77', 'User-Agent': ua })).status).toBe(200);
    let text = textOf(notices().at(-1)!.data);
    expect(text).not.toContain('203.0');
    expect(text).toContain('Origen aproximado: Firefox (Linux).');
    expect(text).not.toContain('secret-token-in-ua');

    // One trusted proxy: the entry it appended is used, masked to the first two numbers.
    api = client(smtpEnv({ TRUSTED_PROXY_HOPS: '1' }));
    a = await account();
    expect((await confirm(a, await issue(a), NEW_PASSWORD, { 'X-Forwarded-For': '10.9.9.9, 203.0.113.77', 'User-Agent': ua })).status).toBe(200);
    text = textOf(notices().at(-1)!.data);
    expect(text).toContain('Origen aproximado: red 203.0.x.x, Firefox (Linux).');
    expect(text).toContain('acortada para que no identifique una conexión');
    expect(text).not.toContain('113.77');
    expect(text).not.toContain('10.9.9.9');

    // Nothing about the origin reaches the database.
    const cols = await sql<{ column_name: string }>(dbUrl, `select column_name from information_schema.columns where table_name in ('users','email_otp_codes')`);
    expect(cols.map((c) => c.column_name).filter((c) => /(^|_)ip(_|$)|agent|device/i.test(c))).toEqual([]);

    // A private address from the chain is not presented as the user's network.
    a = await account();
    expect((await confirm(a, await issue(a), NEW_PASSWORD, { 'X-Forwarded-For': '192.168.1.20' })).status).toBe(200);
    expect(textOf(notices().at(-1)!.data)).not.toContain('Origen aproximado');
  });
});
