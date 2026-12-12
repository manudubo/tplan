import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changeKeycloakPasswordById, resetKeycloakPassword } from './keycloak-admin';
import { __setLogSinkForTests, setMinLogLevel } from '../observability/logger';
import { __resetRecoveryUsageForTests, getRecoveryUsageCounters } from '../observability/recovery-usage';

const SECRET = 's3cret-recovery-client-secret-0123456789';
const PASSWORD = 'correct horse battery staple';
const EMAIL = 'someone.private@example.com';
const USER_ID = '933d5198-29b3-481f-9444-b123456fd596';
const ENV = {
  KEYCLOAK_URL: 'http://kc.test/auth',
  KEYCLOAK_REALM: 'japan-trip',
  KEYCLOAK_RECOVERY_CLIENT_SECRET: SECRET,
  RECOVERY_ALERT_THRESHOLD: '2',
};

let raw: string[];
let restore: () => void;

function fakeKeycloak(tokenStatus = 200) {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    if (u.endsWith('/protocol/openid-connect/token')) return tokenStatus === 200 ? json(200, { access_token: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln' }) : json(tokenStatus, {});
    if (u.includes('/users?')) return json(200, [{ id: USER_ID, email: EMAIL, enabled: true, emailVerified: true }]);
    if (method === 'GET' && u.endsWith(`/users/${USER_ID}`)) return json(200, { id: USER_ID, enabled: true });
    // IDP-01: the recovery reads the credentials first; this user has a password, so the password path runs.
    if (method === 'GET' && u.endsWith(`/users/${USER_ID}/credentials`)) return json(200, [{ id: USER_ID, type: 'password' }]);
    if (u.endsWith('/reset-password')) return new Response(null, { status: 204 });
    if (u.endsWith('/logout')) return new Response(null, { status: 204 });
    return json(404, {});
  });
}

beforeEach(() => {
  setMinLogLevel('info');
  __resetRecoveryUsageForTests();
  raw = [];
  restore = __setLogSinkForTests((_l, line) => raw.push(line));
});
afterEach(() => {
  restore();
  vi.unstubAllGlobals();
  setMinLogLevel(process.env['TEST_LOG_LEVEL'] ?? 'warn');
});

const events = (name: string) => raw.map((l) => JSON.parse(l) as Record<string, unknown>).filter((o) => o['event'] === name);

describe('recovery client usage events (RECOVERY-ALERT-01)', () => {
  it('e-mail recovery logs one recovery.client_used with no identifier', async () => {
    fakeKeycloak();
    await resetKeycloakPassword(ENV, EMAIL, PASSWORD);
    const used = events('recovery.client_used');
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ operation: 'account_recovery', client_id: 'travelmap-recovery' });
    expect(used[0]).not.toHaveProperty('user_ref');
  });

  it('a password change by id logs the operation and a short user_ref', async () => {
    fakeKeycloak();
    await changeKeycloakPasswordById(ENV, USER_ID, PASSWORD);
    expect(events('recovery.client_used')[0]).toMatchObject({ operation: 'password_change', user_ref: '933d5198' });
  });

  it('counts a use even when Keycloak refuses the token (a rotated or stolen secret is worth seeing)', async () => {
    fakeKeycloak(401);
    await expect(resetKeycloakPassword(ENV, EMAIL, PASSWORD)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(events('recovery.client_used')).toHaveLength(1);
    expect(getRecoveryUsageCounters().total).toBe(1);
  });

  it('does not count when recovery is not configured (no Keycloak call is made)', async () => {
    fakeKeycloak();
    await expect(resetKeycloakPassword({ ...ENV, KEYCLOAK_RECOVERY_CLIENT_SECRET: '' }, EMAIL, PASSWORD)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(events('recovery.client_used')).toHaveLength(0);
  });

  it('raises recovery.client_anomaly above the configured threshold', async () => {
    fakeKeycloak();
    for (let i = 0; i < 3; i++) await resetKeycloakPassword(ENV, EMAIL, PASSWORD);
    expect(events('recovery.client_used')).toHaveLength(3);
    expect(events('recovery.client_anomaly')).toHaveLength(1);
  });

  it('no log line of the whole flow holds the e-mail, password, secret, token or full user id', async () => {
    fakeKeycloak();
    await resetKeycloakPassword(ENV, EMAIL, PASSWORD);
    await changeKeycloakPasswordById(ENV, USER_ID, PASSWORD);
    await resetKeycloakPassword(ENV, EMAIL, PASSWORD);
    const all = raw.join('\n');
    expect(all).toContain('recovery.client_anomaly');
    for (const forbidden of [EMAIL, PASSWORD, SECRET, 'eyJhbGci', USER_ID]) expect(all).not.toContain(forbidden);
  });
});
