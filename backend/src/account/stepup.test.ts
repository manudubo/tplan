import { describe, expect, it } from 'vitest';
import { hasStepUpAcr, stepUpAcrRequired, stepUpChallenge, STEPUP_ACR_LEVEL } from './stepup';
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
  it.each([['2'], ['3'], [2]])('accepts %j', (acr) => expect(hasStepUpAcr(acr)).toBe(true));
  it.each([
    [undefined], [null], [''], ['0'], ['1'], [1], ['passkey'], ['urn:mace:incommon:iap:silver'], ['-2'], ['2.5'], [2.5], [' 2'], ['2 '], ['9999'],
    [['2']], [{ acr: '2' }],
  ])('refuses %j (fail closed)', (acr) => expect(hasStepUpAcr(acr)).toBe(false));
});

describe('stepUpChallenge', () => {
  it('tells the page the acr_values and max_age of the sign-in', () => {
    expect(stepUpChallenge()).toEqual({ acr_values: '2', max_age: REAUTH_MAX_AGE_S });
  });
});
