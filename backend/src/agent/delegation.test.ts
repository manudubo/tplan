// Ficha 05: the switch and the reader gated by the delegated grant.
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { assertDelegationAllows, DelegationDeniedError, delegatedTripReader, delegationMode } from './delegation';
import type { DelegatedToken } from '../auth/token-exchange';

const grant = (scopes: string[], expiresAt = 2_000_000): DelegatedToken => ({
  accessToken: 'x.y.z',
  sub: 'user-1',
  azp: 'tplan-agent-runtime',
  audience: ['japan-trip-api'],
  scopes: new Set(scopes),
  expiresAt,
});

describe('delegationMode', () => {
  it('is off unless shadow or on', () => {
    expect(delegationMode(undefined)).toBe('off');
    for (const v of ['', 'off', 'false', 'enforce', 'yes']) expect(delegationMode({ AGENT_TOKEN_EXCHANGE: v })).toBe('off');
    expect(delegationMode({ AGENT_TOKEN_EXCHANGE: ' Shadow ' })).toBe('shadow');
    for (const v of ['on', 'true', '1']) expect(delegationMode({ AGENT_TOKEN_EXCHANGE: v })).toBe('on');
  });
});

describe('delegatedTripReader', () => {
  const inner = { readTrip: vi.fn(async () => null) };

  it('reads when the grant has tplan:read for the same person and is alive', async () => {
    await delegatedTripReader(inner, grant(['tplan:read']), 'user-1', () => 1_000_000).readTrip(7);
    expect(inner.readTrip).toHaveBeenCalledWith(7);
  });

  it.each([
    ['scope', grant(['tplan:write']), 'user-1', 1_000_000],
    ['subject', grant(['tplan:read']), 'user-2', 1_000_000],
    ['expired', grant(['tplan:read'], 1_000_000), 'user-1', 1_000_000],
  ] as const)('refuses on %s, before reading', async (reason, g, sub, now) => {
    inner.readTrip.mockClear();
    const err = await delegatedTripReader(inner, g, sub, () => now).readTrip(7).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DelegationDeniedError);
    expect((err as DelegationDeniedError).reason).toBe(reason);
    expect(inner.readTrip).not.toHaveBeenCalled();
  });

  it('asks the same scope as the HTTP route: account paths need tplan:account', () => {
    expect(() => assertDelegationAllows(grant(['tplan:read']), 'user-1', 'GET', '/api/users/me', 0)).toThrow(DelegationDeniedError);
  });
});
