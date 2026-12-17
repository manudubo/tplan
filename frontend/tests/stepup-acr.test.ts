// Roadmap 03 (docs/design/roadmap/03-step-up-acr-borrado.md): the page half of the ACR step-up for the account deletion.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ instances: [] as Array<{ login: ReturnType<typeof vi.fn> }> }));

vi.mock('keycloak-js', () => ({
  default: class FakeKeycloak {
    authenticated = false;
    tokenParsed: Record<string, unknown> | undefined;
    init = vi.fn(() => new Promise<boolean>(() => {}));
    login = vi.fn(async () => {});
    register = vi.fn(async () => {});
    constructor() { h.instances.push(this); }
  },
}));

import * as auth from '@/auth/keycloak';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ApiError, request } from '@/api/client';
import { DELETE_MESSAGES, classifyDeleteFailure } from '@/modules/accountDeleteMessages';
import { __resetAccountDialogsForTests, openDeleteConfirmDialog } from '@/modules/accountDeleteDialog';
import { classifyPasskeyDeleteFailure, deleteStepUpMessage } from '@/modules/passkeyDelete';
import {
  deletionAcrValues,
  isStepUpAcrEnabled,
  PASSWORD_ACR_VALUES,
  STEPUP_ACR_VALUES,
  stepUpLoginOptions,
} from '@/modules/stepUpFlag';
import { setLocale, t } from '@/i18n';

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  h.instances.length = 0;
  auth.__resetAuthForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  __resetAccountDialogsForTests();
  document.body.innerHTML = '';
  setLocale('en');
});

describe('VITE_STEPUP_ACR', () => {
  it.each([[undefined], [''], ['false'], ['0'], ['off'], ['2']])('is off for %j (the default)', (v) => {
    expect(isStepUpAcrEnabled(v)).toBe(false);
  });
  it.each([['true'], ['1'], ['on'], [' YES ']])('is on for %j', (v) => expect(isStepUpAcrEnabled(v)).toBe(true));
  it('is off in this build (nothing sets it)', () => expect(isStepUpAcrEnabled()).toBe(false));
  it('asks for the passkey level, the same as the backend (acr 2)', () => expect(STEPUP_ACR_VALUES).toBe('2'));
});

describe('the sign-in before a deletion', () => {
  it('off: no acr_values, exactly as before', () => {
    expect(stepUpLoginOptions(false)).toEqual({});
  });
  it('on: asks for acr_values 2', () => {
    expect(stepUpLoginOptions(true)).toEqual({ acrValues: '2' });
  });
  it('reauthenticate() forwards acrValues to keycloak-js, with prompt=login and max_age 0', async () => {
    await auth.reauthenticate('https://example.test/', { acrValues: '2' });
    const kc = h.instances[h.instances.length - 1]!;
    expect(kc.login).toHaveBeenCalledWith(expect.objectContaining({ acrValues: '2', prompt: 'login', maxAge: 0 }));
  });
  it('reauthenticate() without options sends no acrValues', async () => {
    await auth.reauthenticate('https://example.test/');
    const kc = h.instances[h.instances.length - 1]!;
    expect(kc.login.mock.calls[0]![0]).not.toHaveProperty('acrValues');
  });
});

describe('403 step_up_required', () => {
  const stepUp = new ApiError(403, 'step_up_required');
  it('off: an unknown failure, as any code the page does not expect', () => {
    expect(classifyDeleteFailure(stepUp, false)).toBe('other');
  });
  it('on: its own kind, offered as a sign-in again', () => {
    expect(classifyDeleteFailure(stepUp, true)).toBe('stepup');
    expect(classifyDeleteFailure(new ApiError(403, 'reauth_required'), true)).toBe('reauth');
  });
  it('says nothing was deleted and names the passkey, in English and Spanish', () => {
    expect(DELETE_MESSAGES.stepup).toMatch(/passkey.*Nothing was deleted/);
    setLocale('es');
    expect(DELETE_MESSAGES.stepup).toMatch(/passkey.*No se eliminó nada/);
  });
});

// Decision 1 (docs/design/STEPUP-AND-CLIENT-SET.md): the server asks each account for its own level, 2 with a passkey
// and 1 (a fresh password) without one, and names it in the 403; the page asks Keycloak for exactly that.
describe('the level of each account', () => {
  it('asks for the passkey when the profile listed one, else for a fresh password', () => {
    expect(PASSWORD_ACR_VALUES).toBe('1');
    expect(deletionAcrValues(0)).toBe('1');
    expect(deletionAcrValues(1)).toBe('2');
    expect(deletionAcrValues(3)).toBe('2');
  });
  it('passes the level the server named; off, still nothing', () => {
    expect(stepUpLoginOptions(true, '1')).toEqual({ acrValues: '1' });
    expect(stepUpLoginOptions(true, '2')).toEqual({ acrValues: '2' });
    expect(stepUpLoginOptions(false, '1')).toEqual({});
  });
  it.each([[null], [undefined], [''], ['0'], ['12'], ['2 3'], ['passkey']])('anything but one digit (%j) asks for the stricter level', (v) => {
    expect(stepUpLoginOptions(true, v)).toEqual({ acrValues: STEPUP_ACR_VALUES });
  });
});

describe('the problem member acr_values', () => {
  const answer = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 403, headers: { 'Content-Type': 'application/problem+json' } });
  it.each([
    ['1', '1'],
    ['2', '2'],
    ['2 3', null],
    ['<b>', null],
    [2, null],
    [undefined, null],
  ])('acr_values %j is read as %j', async (sent, read) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer({ success: false, code: 'step_up_required', acr_values: sent, max_age: 300 })));
    const err = (await request('/users/me', { method: 'DELETE', auth: false }).catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('step_up_required');
    expect(err.acrValues).toBe(read);
  });
});

const stepUpError = (level: string | null): ApiError =>
  new ApiError(403, 'step_up_required', undefined, [], null, null, null, null, level);

describe('403 step_up_required, by level', () => {
  it('level 1 (no passkey) reads as the reauth: the message does not name a passkey the account does not have', () => {
    expect(classifyDeleteFailure(stepUpError('1'), true)).toBe('reauth');
  });
  it('level 2, or no level, names the passkey', () => {
    expect(classifyDeleteFailure(stepUpError('2'), true)).toBe('stepup');
    expect(classifyDeleteFailure(stepUpError(null), true)).toBe('stepup');
  });
});

describe('the confirmation dialog hands the server level to the sign-in', () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const openWith = async (err: unknown) => {
    const onReauth = vi.fn().mockResolvedValue(undefined);
    openDeleteConfirmDialog({ email: 'ana@example.com', onDeleted: vi.fn(), onReauth }, { remove: vi.fn().mockRejectedValue(err) });
    const input = document.getElementById('delete-account-confirm-input') as HTMLInputElement;
    input.value = 'ana@example.com';
    input.dispatchEvent(new Event('input'));
    (document.getElementById('delete-account-confirm') as HTMLButtonElement).click();
    await flush();
    (document.getElementById('delete-account-reauth') as HTMLButtonElement).click();
    return onReauth;
  };
  it.each([['1'], ['2']])('VITE_STEPUP_ACR on, acr_values %s: "Sign in again" asks for that level', async (level) => {
    vi.stubEnv('VITE_STEPUP_ACR', 'true');
    const onReauth = await openWith(stepUpError(level));
    expect(onReauth).toHaveBeenCalledWith(level);
  });
  it('a plain reauth_required names no level (the page picks it)', async () => {
    const onReauth = await openWith(new ApiError(403, 'reauth_required'));
    expect(onReauth).toHaveBeenCalledWith(undefined);
  });
});

describe('deleting a passkey', () => {
  it('off: step_up_required is an unknown failure, as before', () => {
    expect(classifyPasskeyDeleteFailure(stepUpError('2'), false)).toBe('other');
    expect(classifyPasskeyDeleteFailure(stepUpError('2'))).toBe('other'); // nothing sets the switch in this build
  });
  it('on: its own kind; the reauth stays the reauth', () => {
    expect(classifyPasskeyDeleteFailure(stepUpError('2'), true)).toBe('stepup');
    expect(classifyPasskeyDeleteFailure(new ApiError(403, 'reauth_required'), true)).toBe('reauth');
  });
  it('the message after a sign-in without the passkey says it was not deleted, in English and Spanish', () => {
    expect(deleteStepUpMessage()).toMatch(/passkey.*was not deleted/);
    setLocale('es');
    expect(t('profile.passkeys.stepUp')).toMatch(/No se eliminó la passkey/);
  });
});

describe('the profile page wiring (source)', () => {
  const profile = readFileSync(resolve(__dirname, '../src/pages/profile.ts'), 'utf8');
  it('the account deletion asks for the server level, else the guess from the listed passkeys', () => {
    expect(profile).toContain('function startDeleteReauth(acrValues?: string)');
    expect(profile).toContain('stepUpLoginOptions(undefined, acrValues ?? deletionAcrValues(listedPasskeyIds.length))');
    expect(profile).toContain('onReauth: (acrValues) => startDeleteReauth(acrValues)');
    expect(profile).toContain('onContinue: () => startDeleteReauth()');
  });
  it('a passkey delete that needs the passkey step signs in again once, asking for it, and comes back to the delete', () => {
    expect(profile).toContain("if ((failure === 'reauth' && !afterReauth) || (failure === 'stepup' && !afterReauth))");
    expect(profile).toContain("reauthenticate(appPageUrl('profile.html'), stepUpLoginOptions())");
    expect(profile).toContain("showLastingStatus('passkey-status', deleteStepUpMessage())");
  });
});

// The self-hosted build (deploy/selfhost) passes both switches of roadmap 02 and 03 to Vite, off unless .env says so.
describe('self-hosted build wiring', () => {
  const root = resolve(__dirname, '../..');
  const read = (p: string) => readFileSync(resolve(root, p), 'utf8');
  const lines = (p: string) => read(p).split('\n').map((l) => l.trim());
  // PASSKEY_SIGNAL is on by default since 2026-12-17; STEPUP_ACR stays off until the live Keycloak flow exists.
  it.each([['VITE_PASSKEY_SIGNAL', 'PASSKEY_SIGNAL', 'true'], ['VITE_STEPUP_ACR', 'STEPUP_ACR', 'false']])('%s from %s', (vite, env, on) => {
    const docker = lines('deploy/selfhost/frontend/Dockerfile');
    expect(docker).toContain(`ARG ${vite}=`);
    // Passed on to `npm run build` in the multi-line ENV of the build stage.
    expect(docker.map((l) => l.replace(/\s*\\$/, ''))).toContain(`${vite}=` + '${' + `${vite}}`);
    expect(lines('deploy/selfhost/docker-compose.frontend.yml')).toContain(`${vite}: ` + '${' + `${env}:-${on}}`);
    expect(lines('deploy/selfhost/.env.example')).toContain(`${env}=${on}`);
    expect(read('docs/SELF-HOSTING.md')).toContain(env);
  });
});
