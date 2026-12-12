// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import {
  DELETE_MARKER_KEY,
  DELETE_MARKER_TTL_MS,
  classifyPasskeyDeleteFailure,
  deleteBusyMessage,
  deleteFailedMessage,
  deleteGoneMessage,
  deleteLastMessage,
  deleteNotFreshMessage,
  deletedMessage,
  rememberDelete,
  takeDeleteMarker,
} from '@/modules/passkeyDelete';

function memory() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
}

describe('classifyPasskeyDeleteFailure (ID-D05): status and code, never the server text', () => {
  const api = (status: number, code: string, message = 'server text that must never matter') => new ApiError(status, code, message);
  it.each([
    [api(403, 'reauth_required'), 'reauth'],
    [api(409, 'last_passkey'), 'last'],
    [api(409, 'passkey_busy'), 'busy'],
    [api(404, 'passkey_not_found'), 'gone'],
    [api(503, 'try_again_later'), 'unavailable'],
    [api(429, 'rate_limited'), 'unavailable'],
    [api(500, 'internal_error'), 'other'],
    [api(403, 'email_not_verified'), 'other'],
    [api(409, 'something_else'), 'other'],
    [new TypeError('Failed to fetch'), 'unavailable'],
  ])('%#', (err, expected) => {
    expect(classifyPasskeyDeleteFailure(err)).toBe(expected);
  });
});

describe('delete marker (the Keycloak round trip of a fresh sign-in)', () => {
  it('is read once and holds only a credential id and a time', () => {
    const st = memory();
    rememberDelete('cred-1', 1_000, st);
    expect(Object.keys(JSON.parse(st.map.get(DELETE_MARKER_KEY)!) as object).sort()).toEqual(['at', 'id']);
    expect(takeDeleteMarker(2_000, st)).toBe('cred-1');
    expect(takeDeleteMarker(2_000, st)).toBeNull();
  });
  it('expires after the round trip should have finished and refuses a time from the future', () => {
    const st = memory();
    rememberDelete('c', 1_000, st);
    expect(takeDeleteMarker(1_000 + DELETE_MARKER_TTL_MS + 1, st)).toBeNull();
    rememberDelete('c', 10_000_000, st);
    expect(takeDeleteMarker(1_000, st)).toBeNull();
  });
  it('ignores a malformed marker and survives a storage that throws', () => {
    const st = memory();
    st.map.set(DELETE_MARKER_KEY, 'not json');
    expect(takeDeleteMarker(1, st)).toBeNull();
    st.map.set(DELETE_MARKER_KEY, JSON.stringify({ id: 5, at: 1 }));
    expect(takeDeleteMarker(1, st)).toBeNull();
    const bad = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); }, removeItem: () => { throw new Error('x'); } };
    expect(() => rememberDelete('c', 1, bad)).not.toThrow();
    expect(takeDeleteMarker(1, bad)).toBeNull();
    expect(takeDeleteMarker(1, null)).toBeNull();
  });
});

describe('messages', () => {
  it('are the English catalog text', () => {
    expect(deleteLastMessage()).toBe('You must register another passkey on another device before deleting this one.');
    expect(deleteGoneMessage()).toBe('That passkey was already removed. The list has been refreshed.');
    expect(deleteBusyMessage()).toMatch(/^Another change to your passkeys/);
    expect(deleteFailedMessage()).toMatch(/nothing was changed/);
    expect(deleteNotFreshMessage()).toMatch(/^The sign-in was not completed/);
    expect(deletedMessage()).toBe('Passkey deleted.');
  });
});

describe('profile wiring (source pins)', () => {
  const src = readFileSync(resolve(__dirname, '../src/pages/profile.ts'), 'utf8');
  it('no longer uses the Keycloak delete_credential action: the backend deletes', () => {
    expect(src).not.toContain('delete_credential');
    expect(src.match(/deleteMyPasskey\(/g)).toHaveLength(1);
  });
  it('on reauth_required it signs in again once and remembers which passkey', () => {
    const block = src.slice(src.indexOf('async function performDelete'));
    expect(block.indexOf('rememberDelete(credentialId)')).toBeGreaterThan(-1);
    expect(block.indexOf("failure === 'reauth' && !afterReauth")).toBeGreaterThan(-1); // no redirect loop
    expect(block.indexOf('reauthenticate(')).toBeGreaterThan(block.indexOf('rememberDelete(credentialId)'));
  });
  it('resumes only with a fresh sign-in and a passkey still listed', () => {
    const block = src.slice(src.indexOf('function resumePasskeyDeleteAfterReauth'), src.indexOf('/** D-17/D-18'));
    expect(block).toContain('isFreshSignIn(getAuthTime())');
    expect(block).toContain('listedPasskeyIds.includes(credentialId)');
  });
});
