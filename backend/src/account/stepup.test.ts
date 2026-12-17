import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ACR_LOA_MAP, acrLevel, hasStepUpAcr, requiredStepUpLevel, stepUpAcrRequired, stepUpChallenge, STEPUP_ACR_LEVEL } from './stepup';
import { REAUTH_MAX_AGE_S } from './deletion';

describe('stepUpAcrRequired (STEPUP_REQUIRE_ACR)', () => {
  it.each([[undefined], [''], ['false'], ['0'], ['off'], ['yes'], ['2']])('is off for %j', (v) => {
    expect(stepUpAcrRequired(v === undefined ? {} : { STEPUP_REQUIRE_ACR: v })).toBe(false);
  });
  it('is off without an env at all', () => expect(stepUpAcrRequired(undefined)).toBe(false));
  it.each([['true'], ['1'], [' TRUE ']])('is on for %j', (v) => expect(stepUpAcrRequired({ STEPUP_REQUIRE_ACR: v })).toBe(true));
});

describe('hasStepUpAcr', () => {
  it('needs level 2 (passkey in acr.loa.map)', () => expect(STEPUP_ACR_LEVEL).toBe(2));
  // 'passkey' moved from refused to accepted with the realm's acr.loa.map (terraform/keycloak/stepup-flow.tf): with the map
  // set, Keycloak writes the map's name for the level into the token, so the name is what a passkey step produces.
  it.each([['2'], ['3'], [2], ['passkey']])('accepts %j', (acr) => expect(hasStepUpAcr(acr)).toBe(true));
  it.each([
    [undefined], [null], [''], ['0'], ['1'], [1], ['password'], ['Passkey'], ['gold'], ['urn:mace:incommon:iap:silver'], ['-2'], ['2.5'],
    [2.5], [' 2'], ['2 '], ['9999'], [['2']], [{ acr: '2' }], ['__proto__'], ['constructor'],
  ])('refuses %j (fail closed)', (acr) => expect(hasStepUpAcr(acr)).toBe(false));
  it('level 1 accepts a password sign-in by digit or name, never an SSO cookie (0)', () => {
    expect(hasStepUpAcr('1', 1)).toBe(true);
    expect(hasStepUpAcr('password', 1)).toBe(true);
    expect(hasStepUpAcr('0', 1)).toBe(false);
    expect(acrLevel('toString')).toBeNull();
  });
});

describe('stepUpChallenge', () => {
  it('tells the page the acr_values and max_age of the sign-in', () => {
    expect(stepUpChallenge()).toEqual({ acr_values: '2', max_age: REAUTH_MAX_AGE_S });
  });
});

describe('decision 1: the level comes from the account', () => {
  it('2 with a passkey, 1 with only a password', () => {
    expect(requiredStepUpLevel(true)).toBe(2);
    expect(requiredStepUpLevel(false)).toBe(1);
    expect(stepUpChallenge(1)).toEqual({ acr_values: '1', max_age: REAUTH_MAX_AGE_S });
  });
});

describe('ACR_LOA_MAP is the realm attribute acr.loa.map of terraform/keycloak/stepup-flow.tf', () => {
  it('same names and levels', () => {
    const tf = readFileSync(resolve(__dirname, '../../../terraform/keycloak/stepup-flow.tf'), 'utf8');
    const block = tf.match(/acr_loa_map = \{([^}]*)\}/);
    expect(block, 'local.acr_loa_map in stepup-flow.tf').not.toBeNull();
    const entries = Object.fromEntries([...block![1]!.matchAll(/(\w+)\s*=\s*"(\d+)"/g)].map((m) => [m[1]!, Number(m[2])]));
    expect(entries).toEqual({ ...ACR_LOA_MAP });
  });
});
