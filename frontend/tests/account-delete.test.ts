// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import { DELETE_MESSAGES, classifyDeleteFailure, exportFailureMessage } from '@/modules/accountDeleteMessages';
import {
  DELETE_REAUTH_KEY,
  DELETE_REAUTH_TTL_MS,
  accountDeletedUrl,
  confirmationOk,
  exportFilename,
  isFreshSignIn,
  rememberDeleteReauth,
  takeDeleteReauth,
} from '@/modules/accountDelete';

function memory(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

describe('the re-authentication marker', () => {
  it('is read once, and only while recent', () => {
    const s = memory();
    rememberDeleteReauth(1_000_000, s);
    expect(takeDeleteReauth(1_000_000 + 5_000, s)).toBe(true);
    expect(takeDeleteReauth(1_000_000 + 6_000, s)).toBe(false);
  });
  it('a stale or malformed marker never opens the confirmation', () => {
    const s = memory();
    rememberDeleteReauth(0, s);
    expect(takeDeleteReauth(DELETE_REAUTH_TTL_MS + 1, s)).toBe(false);
    s.setItem(DELETE_REAUTH_KEY, 'soon');
    expect(takeDeleteReauth(10, s)).toBe(false);
    s.setItem(DELETE_REAUTH_KEY, String(10_000_000));
    expect(takeDeleteReauth(0, s)).toBe(false); // from the future
  });
  it('blocked storage means no marker, not an error', () => {
    expect(takeDeleteReauth(0, null)).toBe(false);
    expect(() => rememberDeleteReauth(0, null)).not.toThrow();
  });
});

describe('isFreshSignIn', () => {
  const now = 1_800_000_000_000;
  it('needs a numeric auth_time within 240 s', () => {
    expect(isFreshSignIn(now / 1000 - 10, now)).toBe(true);
    expect(isFreshSignIn(now / 1000 - 241, now)).toBe(false);
    expect(isFreshSignIn(null, now)).toBe(false);
    expect(isFreshSignIn(undefined, now)).toBe(false);
    expect(isFreshSignIn(Number.NaN, now)).toBe(false);
    expect(isFreshSignIn(now / 1000 + 3600, now)).toBe(false);
  });
});

describe('confirmationOk', () => {
  it('ignores case and surrounding spaces, refuses anything else', () => {
    expect(confirmationOk('  ANA@Example.com ', 'ana@example.com')).toBe(true);
    expect(confirmationOk('ana@example', 'ana@example.com')).toBe(false);
    expect(confirmationOk('', 'ana@example.com')).toBe(false);
  });
  it('an account without an address is confirmed by typing DELETE', () => {
    expect(confirmationOk('delete', '')).toBe(true);
    expect(confirmationOk('', '')).toBe(false);
    expect(confirmationOk('nope', '  ')).toBe(false);
  });
});

describe('failures are classified and every message says whether anything was deleted', () => {
  const api = (status: number, code: string) => new ApiError(status, code);
  it.each([
    [api(403, 'reauth_required'), 'reauth'],
    [api(422, 'confirmation_mismatch'), 'mismatch'],
    [api(429, 'rate_limited'), 'rate'],
    [api(503, 'try_again_later'), 'unavailable'],
    [api(409, 'account_deleting'), 'in_progress'],
    [api(401, 'unauthorized'), 'session'],
    [api(500, 'internal_error'), 'other'],
    [api(403, 'email_not_verified'), 'other'],
    [new TypeError('Failed to fetch'), 'network'],
  ] as const)('%#', (err, kind) => {
    expect(classifyDeleteFailure(err)).toBe(kind);
  });
  it('the messages are non-empty and none hides the outcome', () => {
    for (const [kind, text] of Object.entries(DELETE_MESSAGES)) {
      expect(text.length, kind).toBeGreaterThan(20);
      if (kind !== 'in_progress' && kind !== 'other') expect(text, kind).toContain('Nothing was deleted');
    }
    expect(DELETE_MESSAGES.other).toContain('could not tell');
  });
  it('export failures are told apart', () => {
    expect(exportFailureMessage(api(429, 'rate_limited'))).toContain('Too many');
    expect(exportFailureMessage(api(413, 'export_too_large'))).toContain('too large');
    expect(exportFailureMessage(new TypeError('x'))).toContain('reach the server');
    expect(exportFailureMessage(api(500, 'x'))).toContain('Could not export');
  });
});

describe('small helpers', () => {
  it('the export file name carries the local date', () => {
    expect(exportFilename(new Date(2026, 9, 5))).toBe('travelmap-export-2026-10-05.json');
  });
  it('the success page is told when the last part is pending', () => {
    expect(accountDeletedUrl('account-deleted.html', false)).toBe('account-deleted.html');
    expect(accountDeletedUrl('account-deleted.html', true)).toBe('account-deleted.html?pending=1');
  });
});
