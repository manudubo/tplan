import type { Page } from '@playwright/test';
import type { ApiCall, MockApiCalls } from './mockApi';
import { rejectUnmodelled, withViolations } from './unmodelled';
import { flowAnswer } from './contracts';

/**
 * Fakes for the sign-up / recovery code flows, so specs run without Keycloak or a backend. Default
 * answers are the cases of contracts/auth-flows.json (flowAnswer), which the backend's own contract
 * test proves the real routes give; overrides in specs should use flowAnswer() too:
 *
 *   POST /api/auth/email-verify/request            (authenticated)
 *   POST /api/auth/email-verify/confirm   {code}   (authenticated)
 *   POST /api/auth/recovery/request       {email}  (anonymous, always generic)
 *   POST /api/auth/recovery/confirm {email, code, new_password}
 *   POST /api/auth/password-change/request        (authenticated, PWD-OTP-01)
 *   POST /api/auth/password-change/confirm {code, new_password}
 *
 * and for Keycloak's account REST API (`/account/credentials?type=...`), which the passkey
 * onboarding uses to learn whether the user already has a passkey or a password.
 *
 * Register AFTER mockApi(): Playwright runs the most recently registered matching route first,
 * so these answer before mockApi's catch-all.
 */

export interface FakeResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface AuthFlowMockOptions {
  /** The valid 6-digit code for both flows. */
  code?: string;
  /** Flipped to true by a successful email-verify/confirm; share with mockApi({ verification }). */
  verification?: { verified: boolean };
  /** Override the n-th (1-based) answer of an endpoint. */
  verifyRequest?: (n: number) => FakeResponse | undefined;
  verifyConfirm?: (code: string, n: number) => FakeResponse | undefined;
  recoveryRequest?: (email: string, n: number) => FakeResponse | undefined;
  recoveryConfirm?: (body: { email: string; code: string; new_password: string }, n: number) => FakeResponse | undefined;
  passwordChangeRequest?: (n: number) => FakeResponse | undefined;
  passwordChangeConfirm?: (body: { code: string; new_password: string }, n: number) => FakeResponse | undefined;
  /** Delay (ms) before answering confirm calls, to probe double submits. */
  confirmDelayMs?: number;
  /** Probe unmodelled requests on purpose: 599 + `calls.violations`, without failing the test (fixtures/unmodelled.ts). */
  allowUnmodelled?: boolean;
}

const json = (r: FakeResponse) => ({
  status: r.status,
  headers: r.headers,
  contentType: 'application/json',
  body: r.status === 204 ? '' : JSON.stringify(r.body ?? {}),
});

export async function mockAuthFlows(page: Page, options: AuthFlowMockOptions = {}): Promise<MockApiCalls> {
  const validCode = options.code ?? '123456';
  const violations: MockApiCalls['violations'] = [];
  const calls = withViolations([] as ApiCall[], violations) as MockApiCalls;
  // Same shape as mockApi's: the auth routes post no client errors, the list stays empty (not an array member).
  Object.defineProperty(calls, 'clientErrors', { value: [] as string[], enumerable: false });
  const counts: Record<string, number> = {};

  await page.route('**/api/auth/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^.*?\/api/, '');
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204 });
    let body: Record<string, string> = {};
    try {
      body = JSON.parse(request.postData() ?? '{}') as Record<string, string>;
    } catch {
      // empty body
    }
    calls.push({ method: request.method(), path, body });
    // Every flow endpoint is a POST: another verb is a request the fake never saw (the real route answers it itself).
    if (request.method() !== 'POST') return rejectUnmodelled(route, violations, { method: request.method(), path, reason: 'the auth flow endpoints are POST only' }, options.allowUnmodelled);
    const n = (counts[path] = (counts[path] ?? 0) + 1);

    if (path === '/auth/email-verify/request') {
      return route.fulfill(json(options.verifyRequest?.(n) ?? flowAnswer('verify.request.sent')));
    }
    if (path === '/auth/email-verify/confirm') {
      if (options.confirmDelayMs) await new Promise((r) => setTimeout(r, options.confirmDelayMs));
      const override = options.verifyConfirm?.(body['code'] ?? '', n);
      if (override) return route.fulfill(json(override));
      if (body['code'] === validCode) {
        if (options.verification) options.verification.verified = true;
        return route.fulfill(json(flowAnswer('verify.confirm.ok')));
      }
      // The real backend names the failure in `error` and never says how many attempts are left.
      return route.fulfill(json(flowAnswer('verify.confirm.wrong')));
    }
    if (path === '/auth/recovery/request') {
      // Same answer for every address: the real endpoint must not reveal whether one exists.
      return route.fulfill(json(options.recoveryRequest?.(body['email'] ?? '', n) ?? flowAnswer('recovery.request.generic')));
    }
    if (path === '/auth/recovery/confirm') {
      const override = options.recoveryConfirm?.(body as { email: string; code: string; new_password: string }, n);
      if (override) return route.fulfill(json(override));
      // The password policy is checked before the code, like the backend does.
      if ((body['new_password'] ?? '').length < 12) return route.fulfill(json(flowAnswer('recovery.confirm.weak_password')));
      if (body['code'] === validCode) return route.fulfill(json({ status: 200, body: { success: true } }));
      return route.fulfill(json(flowAnswer('recovery.confirm.invalid')));
    }
    if (path === '/auth/password-change/request') {
      return route.fulfill(json(options.passwordChangeRequest?.(n) ?? flowAnswer('pwchange.request.sent')));
    }
    if (path === '/auth/password-change/confirm') {
      if (options.confirmDelayMs) await new Promise((r) => setTimeout(r, options.confirmDelayMs));
      const override = options.passwordChangeConfirm?.(body as { code: string; new_password: string }, n);
      if (override) return route.fulfill(json(override));
      // Like the backend: the password policy is checked before the code.
      if ((body['new_password'] ?? '').length < 12) return route.fulfill(json(flowAnswer('pwchange.confirm.weak_password')));
      if (body['code'] === validCode) return route.fulfill(json(flowAnswer('pwchange.confirm.ok')));
      return route.fulfill(json(flowAnswer('pwchange.confirm.wrong')));
    }
    return rejectUnmodelled(route, violations, { method: request.method(), path, reason: 'no such auth flow endpoint in the fake' }, options.allowUnmodelled);
  });

  return calls;
}

/**
 * Keycloak account API: how many credentials of each type the user has
 * (`GET /realms/<realm>/account/credentials?type=webauthn-passwordless|password`).
 * Register AFTER mockKeycloak*(): it must win over the blanket `**\/realms/**` mock.
 */
export async function mockAccountCredentials(
  page: Page,
  counts: { passkeys?: number; passwords?: number; /** Live passkey ids (shared with mockApi `passkeys.ids`): the list follows the deletes. */ passkeyIds?: string[] } = {},
): Promise<void> {
  await page.route('**/realms/*/account/credentials**', async (route) => {
    const request = route.request();
    const origin = request.headers()['origin'];
    const cors = {
      'access-control-allow-origin': origin ?? '*',
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type, authorization, accept',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const type = new URL(request.url()).searchParams.get('type') ?? '';
    const live = type !== 'password' ? counts.passkeyIds : undefined;
    const n = live ? live.length : type === 'password' ? (counts.passwords ?? 0) : (counts.passkeys ?? 0);
    const credential = (i: number) => ({
      credential: { id: live ? live[i]! : `c${i}`, type, userLabel: `${type} ${i}`, createdDate: 1_700_000_000_000 + i },
    });
    return route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify([{ type, userCredentialMetadatas: Array.from({ length: n }, (_v, i) => credential(i)) }]),
    });
  });
}

/** Init script: this browser can create a passkey (headless Chromium has no platform authenticator). */
export const WEBAUTHN_SUPPORTED = `
  Object.defineProperty(window, 'PublicKeyCredential', {
    configurable: true, writable: true,
    value: Object.assign(function PublicKeyCredential() {}, {
      isUserVerifyingPlatformAuthenticatorAvailable: () => Promise.resolve(true),
    }),
  });
`;

/** Init script: no WebAuthn at all (old browsers, privacy extensions). */
export const WEBAUTHN_UNSUPPORTED = `
  try { delete window.PublicKeyCredential; } catch (e) {}
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, writable: true, value: undefined });
`;
