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
import { ApiError } from '@/api/client';
import { DELETE_MESSAGES, classifyDeleteFailure } from '@/modules/accountDeleteMessages';
import { isStepUpAcrEnabled, STEPUP_ACR_VALUES, stepUpLoginOptions } from '@/modules/stepUpFlag';
import { setLocale } from '@/i18n';

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  h.instances.length = 0;
  auth.__resetAuthForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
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
