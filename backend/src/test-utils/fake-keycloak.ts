import { vi } from 'vitest';
import type { Env } from '../types';
import { testEnv } from './db';

/**
 * A fake Keycloak Admin API for the account-deletion tests: it answers the token endpoint and the few
 * admin calls the deletion code makes, keeps a user list, records every call, and can be told to fail a
 * given stage a number of times (failure injection at each step). Every other URL goes to the real fetch.
 *
 * It models what the real server does that the code relies on: 404 for a user that is gone (so a repeated
 * DELETE answers 404), and `enabled=false` + logout as separate calls.
 */
export type Stage = 'token' | 'get' | 'list' | 'disable' | 'logout' | 'delete' | 'credentials' | 'credential_delete';
export type FailMode = '404' | '500' | '503' | 'throw';

export interface FakeKeycloak {
  users: Map<string, { id: string; enabled: boolean }>;
  calls: { stage: Stage; method: string; id?: string }[];
  /** Credentials per user id (ID-D05): the admin `GET /users/{id}/credentials` and `DELETE .../credentials/{credId}`. */
  credentials: Map<string, { id: string; type: string; [field: string]: unknown }[]>;
  /**
   * Give the user a credential of `type` ('webauthn-passwordless', 'password'); returns its id. `extra` overrides or adds
   * fields of the representation Keycloak answers (userLabel, createdDate, credentialData...).
   */
  addCredential(userId: string, type: string, extra?: Record<string, unknown>): string;
  /** Ids whose sessions were ended. */
  loggedOut: string[];
  /** Fail the next `times` calls of `stage` (default: every call until `heal`). */
  fail(stage: Stage, mode: FailMode, times?: number): void;
  heal(stage?: Stage): void;
  add(id: string): void;
  /** Ids that exist (GET /users/{id} finds them) but are missing from the paged listing, as when a user is created mid-sweep. */
  unlisted: Set<string>;
  count(stage: Stage): number;
  uninstall(): void;
  env: Env;
}

let seq = 0;
/** A Keycloak-shaped id (the deletion code only calls Keycloak for UUIDs). */
export const kcId = (): string => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

export function installFakeKeycloak(overrides: Partial<Env> = {}): FakeKeycloak {
  const env = testEnv({ KEYCLOAK_RECOVERY_CLIENT_SECRET: 's'.repeat(32), EVENTS_HMAC_SECRET: 'e'.repeat(64), ...overrides });
  const state = {
    users: new Map<string, { id: string; enabled: boolean }>(),
    calls: [] as FakeKeycloak['calls'],
    loggedOut: [] as string[],
  };
  const unlisted = new Set<string>();
  const credentials = new Map<string, { id: string; type: string; [field: string]: unknown }[]>();
  let credSeq = 0;
  const failures = new Map<Stage, { mode: FailMode; times: number }>();
  const prior = globalThis.fetch;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const base = `${env.KEYCLOAK_URL}`;

  const injected = (stage: Stage): Response | undefined => {
    const f = failures.get(stage);
    if (!f || f.times <= 0) return undefined;
    f.times--;
    if (f.mode === 'throw') throw new TypeError('fetch failed (fake keycloak down)');
    return json(Number(f.mode), { error: 'injected', secret_detail: 'do-not-leak' });
  };

  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const isToken = url.endsWith('/protocol/openid-connect/token');
    const isAdmin = url.includes('/admin/realms/');
    if (!isToken && !isAdmin) return prior(input as RequestInfo, init);
    if (!url.startsWith(base)) return json(404, { error: 'wrong base' });
    const method = (init.method ?? 'GET').toUpperCase();
    const record = (stage: Stage, id?: string) => state.calls.push({ stage, method, ...(id ? { id } : {}) });

    if (isToken) {
      record('token');
      return injected('token') ?? json(200, { access_token: 'fake-service-token', token_type: 'Bearer' });
    }
    const headers = new Headers(init.headers);
    if (headers.get('authorization') !== 'Bearer fake-service-token') return json(401, { error: 'no token' });

    if (method === 'GET' && /\/users\?/.test(url)) {
      record('list');
      const bad = injected('list');
      if (bad) return bad;
      const q = new URL(url).searchParams;
      const first = Number(q.get('first') ?? 0);
      const max = Number(q.get('max') ?? 100);
      return json(200, [...state.users.values()].filter((u) => !unlisted.has(u.id)).slice(first, first + max).map((u) => ({ id: u.id })));
    }
    const cm = /\/users\/([^/?]+)\/credentials(?:\/([^/?]+))?$/.exec(url);
    if (cm) {
      const owner = cm[1]!;
      if (!state.users.has(owner)) {
        record(cm[2] ? 'credential_delete' : 'credentials', owner);
        return json(404, {});
      }
      const own = credentials.get(owner) ?? [];
      if (method === 'GET' && !cm[2]) {
        record('credentials', owner);
        return injected('credentials') ?? json(200, own.map((c) => ({ createdDate: 1, userLabel: 'secret-label', ...c })));
      }
      if (method === 'DELETE' && cm[2]) {
        record('credential_delete', owner);
        const bad = injected('credential_delete');
        if (bad) return bad;
        const i = own.findIndex((c) => c.id === cm[2]);
        if (i < 0) return json(404, {});
        own.splice(i, 1);
        return new Response(null, { status: 204 });
      }
      return json(404, {});
    }
    const m = /\/users\/([^/?]+)(\/logout)?$/.exec(url);
    if (!m) return json(404, {});
    const id = m[1]!;
    const user = state.users.get(id);
    if (m[2] === '/logout' && method === 'POST') {
      record('logout', id);
      const bad = injected('logout');
      if (bad) return bad;
      if (!user) return json(404, {});
      state.loggedOut.push(id);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET') {
      record('get', id);
      return injected('get') ?? (user ? json(200, { id, enabled: user.enabled }) : json(404, {}));
    }
    if (method === 'PUT') {
      record('disable', id);
      const bad = injected('disable');
      if (bad) return bad;
      if (!user) return json(404, {});
      Object.assign(user, JSON.parse(String(init.body)) as object);
      return new Response(null, { status: 204 });
    }
    if (method === 'DELETE') {
      record('delete', id);
      const bad = injected('delete');
      if (bad) return bad;
      if (!user) return json(404, {});
      state.users.delete(id);
      return new Response(null, { status: 204 });
    }
    return json(404, {});
  });

  return {
    ...state,
    env,
    unlisted,
    credentials,
    addCredential: (userId, type, extra = {}) => {
      const id = `11111111-1111-4111-8111-${String(++credSeq).padStart(12, '0')}`;
      credentials.set(userId, [...(credentials.get(userId) ?? []), { ...extra, id, type }]);
      return id;
    },
    fail: (stage, mode, times = Number.POSITIVE_INFINITY) => void failures.set(stage, { mode, times }),
    heal: (stage) => (stage ? void failures.delete(stage) : failures.clear()),
    add: (id) => void state.users.set(id, { id, enabled: true }),
    count: (stage) => state.calls.filter((c) => c.stage === stage).length,
    uninstall: () => spy.mockRestore(),
  };
}
