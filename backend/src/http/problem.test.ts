import { describe, expect, it } from 'vitest';
import { Hono, type Context } from 'hono';
import { PROBLEM_CONTENT_TYPE, PROBLEM_MEMBERS, problem, problemBody, problemTitle, problemType } from './problem';
import { problemViolations } from '../test-utils/problem';

function appAnswering(handler: (c: Context) => Response) {
  const app = new Hono();
  app.get('/api/x/:id', handler);
  return app;
}

describe('problem() (RFC 9457 phase 0)', () => {
  it('answers application/problem+json with the RFC members and the legacy ones, status unchanged', async () => {
    const res = await appAnswering((c) => problem(c, 409, 'stale_trip', { error: 'Someone else changed this trip.', instance: true })).request('/api/x/12');
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toBe(PROBLEM_CONTENT_TYPE);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      type: problemType('stale_trip'),
      title: 'Stale trip',
      status: 409,
      detail: 'Someone else changed this trip.',
      instance: '/api/x/12',
      code: 'stale_trip',
      success: false,
      error: 'Someone else changed this trip.',
    });
    expect(problemViolations(res.status, res.headers, body)).toEqual([]);
  });

  it('a code-only error keeps `error` equal to the code (what the frontend compared before) and a readable detail', () => {
    const body = problemBody(401, 'invalid_token');
    expect(body).toMatchObject({ code: 'invalid_token', error: 'invalid_token', title: 'Invalid token', detail: 'Invalid token' });
  });

  it('keeps headers set before (WWW-Authenticate) and sends Retry-After with the legacy retryAfter', async () => {
    const res = await appAnswering((c) => {
      c.header('WWW-Authenticate', 'Bearer');
      return problem(c, 429, 'rate_limited', { retryAfter: 30 });
    }).request('/api/x/1');
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(res.headers.get('retry-after')).toBe('30');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['retryAfter']).toBe(30);
    expect(problemViolations(res.status, res.headers, body)).toEqual([]);
  });

  it('carries extensions (issues) but an extension never replaces a member', () => {
    const body = problemBody(422, 'validation_error', {
      error: 'Validation failed',
      extensions: { issues: [], status: 200, success: true, code: 'other', type: 'x', instance: '/elsewhere' },
    }, '/api/trips');
    expect(body).toMatchObject({ status: 422, success: false, code: 'validation_error', type: problemType('validation_error'), instance: '/api/trips', issues: [] });
  });

  it('leaves instance out unless asked: a denied 404 stays the same body as a missing one, no secret path echoed', async () => {
    const res = await appAnswering((c) => problem(c, 404, 'not_found', { error: 'Not found' })).request('/api/x/secret');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('instance');
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('every problem carries the listed members', () => {
    const body = problemBody(500, 'internal_error');
    for (const m of PROBLEM_MEMBERS) expect(body).toHaveProperty(m);
    expect(problemTitle('')).toBe('Error');
  });

  it('the contract check names what is missing', () => {
    const wrong = problemViolations(400, new Headers({ 'content-type': 'application/json' }), { success: false, error: 'Invalid id' });
    expect(wrong.join('\n')).toMatch(/content-type/);
    expect(wrong.join('\n')).toMatch(/"type"/);
    expect(wrong.join('\n')).toMatch(/"code"/);
    const { issues: _dropped, ...withoutIssues } = problemBody(422, 'validation_error');
    expect(problemViolations(422, new Headers({ 'content-type': PROBLEM_CONTENT_TYPE }), withoutIssues).join()).toMatch(/issues/);
  });

  it('a 422 always carries the legacy issues list, empty when the rule is not about a field', () => {
    expect(problemBody(422, 'weak_password')['issues']).toEqual([]);
    expect(problemBody(400, 'invalid_id')).not.toHaveProperty('issues');
  });
});
