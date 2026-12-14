// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { isValid, mapServerIssues, validateTripForm } from '@/pages/trip-edit/model';

// Client half of contracts/trip-field-corpus.json. The backend half
// (backend/src/validation/trip-field-corpus.test.ts) runs the same cases through
// CreateTripSchema, so "the form accepts it" can never mean "the API answers 422".

type Part = string | { repeat: [string, number] } | { concat: Part[] };
interface Case {
  id: string;
  name: Part;
  description: Part;
  start_date: Part;
  end_date: Part;
  cover: Part;
  client: 'ok' | 'reject';
  server: 'ok' | 'reject';
}
const { cases } = JSON.parse(
  readFileSync(join(__dirname, '../../contracts/trip-field-corpus.json'), 'utf8'),
) as { cases: Case[] };

function expand(p: Part): string {
  if (typeof p === 'string') return p;
  if ('repeat' in p) return p.repeat[0].repeat(p.repeat[1]);
  return p.concat.map(expand).join('');
}

const run = (c: Case) =>
  validateTripForm({
    name: expand(c.name),
    description: expand(c.description),
    start_date: expand(c.start_date),
    end_date: expand(c.end_date),
    cover: expand(c.cover),
  });

describe('trip create corpus (client side)', () => {
  it.each(cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const { errors } = run(c);
    expect(isValid(errors) ? 'ok' : 'reject').toBe(c.client);
  });

  it('never accepts what the server rejects', () => {
    for (const c of cases) {
      if (isValid(run(c).errors)) expect(c.server, c.id).toBe('ok');
    }
  });

  it('the payload it builds has no NUL, no outer blanks and null for empty optionals', () => {
    for (const c of cases) {
      const { payload } = run(c);
      expect(payload.name, c.id).toBe(payload.name.trim());
      expect(payload.name.includes('\u0000'), c.id).toBe(false);
      expect(payload.description?.includes('\u0000') ?? false, c.id).toBe(false);
      expect(payload.cover_image_url?.includes('\u0000') ?? false, c.id).toBe(false);
      for (const k of ['description', 'start_date', 'end_date', 'cover_image_url'] as const) {
        expect(payload[k], `${c.id}.${k}`).not.toBe('');
      }
    }
  });

  it('marks the field the server would blame', () => {
    const by = (id: string) => run(cases.find((c) => c.id === id)!).errors;
    expect(Object.keys(by('year-5-digits'))).toEqual(['start_date']);
    expect(by('year-5-digits').start_date).toMatch(/four digits/);
    expect(Object.keys(by('year-0000'))).toEqual(['start_date']);
    expect(Object.keys(by('start-after-end'))).toEqual(['end_date']);
    expect(Object.keys(by('name-256'))).toEqual(['name']);
    expect(Object.keys(by('cover-javascript'))).toEqual(['cover']);
  });
});

describe('mapServerIssues', () => {
  it('turns server issues into plain messages on the matching fields', () => {
    expect(mapServerIssues([
      { path: 'start_date', code: 'invalid_string', params: { validation: 'date' }, message: 'Invalid date' },
      { path: 'end_date', code: 'date_order', params: { start: 'start_date', end: 'end_date' }, message: 'end_date must be on or after start_date' },
      { path: 'name', code: 'too_small', params: { minimum: 1, type: 'string' }, message: 'String must contain at least 1 character(s)' },
      { path: 'cover_image_url', code: 'invalid_string', params: { validation: 'url' }, message: 'Invalid url' },
    ])).toEqual({
      start_date: 'Enter a valid start date.',
      end_date: 'The trip cannot end before it starts.',
      name: 'Give your trip a name.',
      cover: 'The link must start with http:// or https://',
    });
  });

  it('maps the remaining codes, never reading the English message (FP-15)', () => {
    expect(mapServerIssues([{ path: 'name', code: 'too_big', params: { maximum: 255, type: 'string' }, message: 'x' }]).name).toMatch(/under 255/);
    expect(mapServerIssues([{ path: 'name', code: 'invalid_string', params: { validation: 'regex' }, message: 'x' }]).name).toMatch(/cannot be saved/);
    expect(mapServerIssues([{ path: 'end_date', code: 'year_min', message: 'x' }]).end_date).toMatch(/four digits/);
    expect(mapServerIssues([{ path: 'description', code: 'invalid_string', params: { validation: 'regex' }, message: 'x' }]).description).toMatch(/cannot be saved/);
    expect(mapServerIssues([{ path: 'name', message: 'weird' }]).name).toBe('Check the trip name.');
    // The old text-matching is gone: an English message alone no longer decides the field text.
    expect(mapServerIssues([{ path: 'name', message: 'String must contain at least 1 character(s)' }]).name).toBe('Check the trip name.');
  });

  it('ignores paths that are not fields of the form, and missing issues', () => {
    expect(mapServerIssues([{ path: 'is_public', message: 'Expected boolean' }, { path: '', message: 'x' }])).toEqual({});
    expect(mapServerIssues(undefined)).toEqual({});
  });

  it('keeps the first message per field', () => {
    expect(mapServerIssues([
      { path: 'start_date', code: 'invalid_string', params: { validation: 'date' }, message: 'Invalid date' },
      { path: 'start_date', code: 'year_min', message: 'year must be 0001 or later' },
    ]).start_date).toBe('Enter a valid start date.');
  });
});
