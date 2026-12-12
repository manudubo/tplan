// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { installPromiseWithResolvers, withResolvers } from '@/auth/promiseWithResolvers';

describe('Promise.withResolvers polyfill', () => {
  it('resolves through the returned resolver', async () => {
    const { promise, resolve } = withResolvers<number>();
    resolve(7);
    await expect(promise).resolves.toBe(7);
  });

  it('rejects through the returned rejecter', async () => {
    const { promise, reject } = withResolvers<number>();
    reject(new Error('no'));
    await expect(promise).rejects.toThrow('no');
  });

  it('installs the method on a constructor that lacks it, and only then', async () => {
    class OldPromise<T> extends Promise<T> {}
    // A stand-in for an old browser: the method is not there.
    Object.defineProperty(OldPromise, 'withResolvers', { value: undefined, configurable: true });
    expect(installPromiseWithResolvers(OldPromise as unknown as PromiseConstructor)).toBe(true);
    const api = OldPromise as unknown as { withResolvers: <T>() => ReturnType<typeof withResolvers<T>> };
    const { promise, resolve } = api.withResolvers<string>();
    resolve('ok');
    await expect(promise).resolves.toBe('ok');
    // Second call: already there, left alone.
    expect(installPromiseWithResolvers(OldPromise as unknown as PromiseConstructor)).toBe(false);
  });

  it('leaves a native implementation untouched', () => {
    const before = (Promise as unknown as { withResolvers?: unknown }).withResolvers;
    installPromiseWithResolvers();
    expect((Promise as unknown as { withResolvers?: unknown }).withResolvers).toBe(before);
  });
});
