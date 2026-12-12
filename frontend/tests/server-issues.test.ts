// Client half of contracts/validation-issues.json (FP-15). The backend half (backend/src/validation/issues-contract.test.ts)
// proves the API sends these codes and params; this one proves every code reads as its own sentence in English and
// Spanish, picked by code and params and never by the English `message`.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setLocale } from '@/i18n/locale';
import { fieldErrorsFromIssues, issueText, saveErrorText, type ServerIssue } from '@/modules/serverIssues';

const contract = JSON.parse(readFileSync(join(__dirname, '../../contracts/validation-issues.json'), 'utf8')) as {
  rule_codes: string[];
  zod_codes: string[];
  cases: Array<{ id: string; issues: Array<{ path: string; code: string; params?: Record<string, unknown> }> }>;
};

/** Params a zod code needs to read as something better than "check this value". */
const SAMPLE_PARAMS: Record<string, Record<string, unknown>> = {
  too_small: { minimum: 1, type: 'string' },
  too_big: { maximum: 255, type: 'string' },
  invalid_string: { validation: 'date' },
  too_many_rates: { maximum: 20 },
  too_many_expenses: { maximum: 2000 },
  too_many_days: { maximum: 366 },
  too_many_activities: { maximum: 3000 },
};

const ENGLISH_MESSAGE = 'String must contain at least 1 character(s)';
const sample = (code: string): ServerIssue => ({ path: 'x', code, params: SAMPLE_PARAMS[code], message: ENGLISH_MESSAGE });

describe.each(['en', 'es'] as const)('every contract code has its own text (%s)', (lang) => {
  it.each([...contract.rule_codes, ...contract.zod_codes.filter((c) => c !== 'custom')])('%s', (code) => {
    if (lang === 'es') setLocale('es');
    const generic = issueText({ path: 'x', code: 'no_such_code' });
    const text = issueText(sample(code));
    expect(text).not.toBe(generic);
    expect(text).not.toContain(ENGLISH_MESSAGE);
    expect(text).not.toMatch(/\{\w+\}/); // every placeholder filled
  });
});

describe('the contract cases read in the language of the page', () => {
  it.each(contract.cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const en = c.issues.map(issueText);
    setLocale('es');
    const es = c.issues.map(issueText);
    expect(es).not.toEqual(en);
    for (const text of [...en, ...es]) expect(text).not.toMatch(/\{\w+\}/);
  });
});

describe('one helper for every screen', () => {
  const err = { status: 422, issues: [{ path: 'end_date', code: 'date_order', params: { start: 'start_date', end: 'end_date' }, message: 'end_date must be on or after start_date' }] };

  it('wraps the translated details in the screen sentence; the English message never shows', () => {
    setLocale('es');
    const text = saveErrorText(err, { invalid: (d) => `Revisá: ${d}.`, other: 'otro' });
    expect(text).toBe('Revisá: El final no puede ser anterior al inicio.');
    expect(text).not.toContain('must be on or after');
  });

  it('statuses, network and the rest', () => {
    const texts = { invalid: (d: string) => d, invalidPlain: 'plain', status: { 429: 'slow down' }, network: 'offline', other: 'other' };
    expect(saveErrorText({ status: 429 }, texts)).toBe('slow down');
    expect(saveErrorText(new TypeError('x'), texts)).toBe('offline');
    expect(saveErrorText({ status: 500 }, texts)).toBe('other');
    expect(saveErrorText({ status: 422, issues: [{ path: 'a', message: 'no code: older backend' }] }, texts)).toBe('plain');
  });

  it('maps fields by path, first issue wins, special wording per form', () => {
    const issues: ServerIssue[] = [
      { path: 'name', code: 'too_small', params: { minimum: 1, type: 'string' } },
      { path: 'name', code: 'too_big', params: { maximum: 9, type: 'string' } },
      { path: 'lat', code: 'coordinate_range', params: { axis: 'lat', minimum: -90, maximum: 90 } },
      { path: 'other', code: 'too_big' },
    ];
    expect(fieldErrorsFromIssues(issues, { name: 'name', lat: 'where' } as const)).toEqual({
      name: 'Fill in this field.',
      where: 'The location on the map is not valid.',
    });
    expect(fieldErrorsFromIssues(issues, { name: 'name' } as const, () => 'Name it.')).toEqual({ name: 'Name it.' });
  });
});
