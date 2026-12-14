import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/auth/keycloak', () => ({
  getToken: vi.fn().mockResolvedValue('mock-token'),
  isAuthenticated: vi.fn().mockReturnValue(true),
  login: vi.fn().mockResolvedValue(undefined),
  revalidateSession: vi.fn().mockResolvedValue(true),
  expireSession: vi.fn(),
  getAuthStatus: vi.fn().mockReturnValue('authenticated'),
}));

vi.mock('@/auth/authStatusUI', () => ({
  showSessionEndedNotice: vi.fn(),
  showSessionDoubtNotice: vi.fn(),
}));

// Import AFTER mocks are set up
import { ApiError } from '@/api/client';

describe('ApiError', () => {
  it('has status, code, name=ApiError, and is instanceof Error', () => {
    const err = new ApiError(404, 'not_found');
    expect(err.status).toBe(404);
    expect(err.code).toBe('not_found');
    expect(err.name).toBe('ApiError');
    expect(err instanceof Error).toBe(true);
  });

  it('uses default message when none provided', () => {
    const err = new ApiError(404, 'not_found');
    expect(err.message).toContain('API error 404');
  });

  it('uses explicit message when provided', () => {
    const err = new ApiError(500, 'internal_error', 'Custom message');
    expect(err.message).toBe('Custom message');
  });
});

describe('ApiError Retry-After (WP-03)', () => {
  async function failing(status: number, headers: Record<string, string>): Promise<InstanceType<typeof ApiError>> {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: false, code: 'rate_limited' }), { status, headers: { 'Content-Type': 'application/json', ...headers } }),
    );
    const { getMyTrips } = await import('@/api/client');
    return (await getMyTrips().then(() => null, (e: unknown) => e)) as InstanceType<typeof ApiError>;
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it('a 429 carries the seconds the server asked to wait', async () => {
    expect((await failing(429, { 'Retry-After': '30' })).retryAfterSec).toBe(30);
  });
  it('an HTTP date becomes the seconds until then; garbage and absence are null', async () => {
    const soon = new Date(Date.now() + 45_000).toUTCString();
    const seconds = (await failing(429, { 'Retry-After': soon })).retryAfterSec;
    expect(seconds).toBeGreaterThan(40);
    expect(seconds).toBeLessThanOrEqual(46);
    expect((await failing(429, { 'Retry-After': 'soon' })).retryAfterSec).toBeNull();
    expect((await failing(500, {})).retryAfterSec).toBeNull();
  });
});

describe('UX-01: a third-party failure is not the app being down', () => {
  // Same module graph for the client and the banner, so the client's reports reach this banner.
  async function load() {
    vi.resetModules();
    const client = await import('@/api/client');
    const banner = await import('@/modules/offlineBanner');
    const stop = banner.initOfflineBanner({ isOnline: () => true });
    const text = (): string => document.getElementById(banner.OFFLINE_BANNER_ID)?.textContent ?? '';
    return { client, stop, text };
  }
  const answer = (status: number, body: string | null, type = 'application/json'): void => {
    vi.spyOn(global, 'fetch').mockImplementation(async () => new Response(body, { status, headers: { 'Content-Type': type } }));
  };
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; });

  it('the news source failing (502 upstream_unavailable) twice: no banner, and the error says which kind', async () => {
    const { client, stop, text } = await load();
    answer(502, JSON.stringify({ success: false, error: 'feed_unavailable', code: 'upstream_unavailable' }));
    for (let i = 0; i < 3; i++) {
      const err = await client.getCityFeed('news', { city: 'Kyoto', country: 'JP', lang: 'en' }).then(() => null, (e: unknown) => e);
      expect(err).toMatchObject({ status: 502, code: 'upstream_unavailable' });
    }
    expect(text()).toBe('');
    stop();
  });

  it('a proxy page 502 twice (the app is away): "Cannot reach the server"', async () => {
    const { client, stop, text } = await load();
    answer(502, '<html>Bad Gateway</html>', 'text/html');
    for (let i = 0; i < 2; i++) await client.getMyTrips().catch(() => null);
    expect(text()).toContain('Cannot reach the server');
    stop();
  });

  it('our own server answering 503 twice: it is having trouble, not unreachable', async () => {
    const { client, stop, text } = await load();
    answer(503, JSON.stringify({ success: false, error: 'try_again_later', code: 'service_unavailable' }));
    for (let i = 0; i < 2; i++) await client.getMyTrips().catch(() => null);
    expect(text()).toContain('The server is having trouble');
    expect(text()).not.toContain('Cannot reach');
    stop();
  });
});

describe('request() 401 handling (G5: revalidate once, never auto-redirect)', () => {
  // Fresh module graph per test so the module-level guards (shared revalidation, persistent
  // rejection) reset. Mocks are re-created too, so they are re-imported via load().
  async function load() {
    vi.resetModules();
    const client = await import('@/api/client');
    const kc = await import('@/auth/keycloak');
    const ui = await import('@/auth/authStatusUI');
    // restoreAllMocks (afterEach) also clears the factory defaults.
    vi.mocked(kc.getToken).mockResolvedValue('mock-token');
    vi.mocked(kc.isAuthenticated).mockReturnValue(true);
    vi.mocked(kc.revalidateSession).mockResolvedValue(true);
    vi.mocked(kc.getAuthStatus).mockReturnValue('authenticated');
    return {
      client,
      login: vi.mocked(kc.login),
      revalidate: vi.mocked(kc.revalidateSession),
      getToken: vi.mocked(kc.getToken),
      notice: vi.mocked(ui.showSessionEndedNotice),
      doubt: vi.mocked(ui.showSessionDoubtNotice),
      expire: vi.mocked(kc.expireSession),
    };
  }

  const ok = (data: unknown = []): Response =>
    new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const status = (code: number, body: unknown = { success: false, code: 'x' }): Response =>
    new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });

  /** Answers per call in order; the last answer repeats. */
  function answers(...list: Array<() => Response>) {
    let i = 0;
    return vi.spyOn(global, 'fetch').mockImplementation(async () => list[Math.min(i++, list.length - 1)]!());
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('persistent 401 (token refreshed, API still refuses it)', () => {
    it('rejects with ApiError(401) instead of hanging', async () => {
      const { client } = await load();
      answers(() => status(401));
      const p = client.getMyTrips();
      await expect(p).rejects.toBeInstanceOf(client.ApiError);
      await expect(p).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    });

    it('token_revoked (RI-01, a token older than the account recovery) is handled like any 401: one revalidation, one retry, then the notice', async () => {
      const { client, login, revalidate, notice } = await load();
      const revoked = { success: false, error: 'token_revoked', code: 'token_revoked' };
      const fetchSpy = answers(() => status(401, revoked));
      await expect(client.getMyTrips()).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(notice).toHaveBeenCalledTimes(1);
      expect(login).not.toHaveBeenCalled();
    });

    it('revalidates once, retries once, shows the notice and never calls login()', async () => {
      const { client, login, revalidate, notice, expire } = await load();
      const fetchSpy = answers(() => status(401));
      await client.getMyTrips().catch(() => undefined);
      // WP-03: the page becomes a guest's (header and bottom bar), so the notice does not contradict a "signed in" header.
      expect(expire).toHaveBeenCalledTimes(1);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(revalidate).toHaveBeenCalledWith(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(notice).toHaveBeenCalledTimes(1);
      expect(login).not.toHaveBeenCalled();
    });

    it('does not loop: repeated calls after it never redirect and stop retrying', async () => {
      const { client, login, revalidate, notice } = await load();
      const fetchSpy = answers(() => status(401));
      for (let i = 0; i < 5; i++) await client.getMyTrips().catch(() => undefined);
      expect(login).not.toHaveBeenCalled();
      expect(revalidate).toHaveBeenCalledTimes(1); // only the first call revalidated
      expect(fetchSpy).toHaveBeenCalledTimes(6); // 2 for the first call, then 1 each
      expect(notice).toHaveBeenCalledTimes(5);
    });

    it('revalidates and retries again after an authenticated request succeeded', async () => {
      const { client, revalidate } = await load();
      answers(() => status(401), () => status(401), () => ok(), () => status(401), () => ok());
      await client.getMyTrips().catch(() => undefined);
      await client.getMyTrips(); // 200: the persistent-rejection latch clears
      await client.getMyTrips(); // 401 then 200 after a refresh
      expect(revalidate).toHaveBeenCalledTimes(2);
    });
  });

  describe('401 that a refresh fixes', () => {
    it('retries with a new token and resolves with the data, no notice, no redirect', async () => {
      const { client, login, notice, getToken } = await load();
      getToken.mockResolvedValueOnce('stale').mockResolvedValueOnce('fresh');
      const fetchSpy = answers(() => status(401), () => ok([{ id: 1 }]));
      await expect(client.getMyTrips()).resolves.toEqual([{ id: 1 }]);
      const auth = fetchSpy.mock.calls.map((c) => (c[1]?.headers as Record<string, string>)['Authorization']);
      expect(auth).toEqual(['Bearer stale', 'Bearer fresh']);
      expect(notice).not.toHaveBeenCalled();
      expect(login).not.toHaveBeenCalled();
    });

    it('replays the same method and body on the retry', async () => {
      const { client } = await load();
      const fetchSpy = answers(() => status(401), () => ok({ id: 7 }));
      await client.createTrip({ name: 'Kyoto' });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      for (const call of fetchSpy.mock.calls) {
        expect(call[1]?.method).toBe('POST');
        expect(call[1]?.body).toBe(JSON.stringify({ name: 'Kyoto' }));
      }
    });
  });

  describe('concurrent 401s', () => {
    it('share one revalidation, each retries once, all resolve', async () => {
      const { client, revalidate, notice, login } = await load();
      let release!: (alive: boolean) => void;
      revalidate.mockImplementationOnce(() => new Promise<boolean>((r) => { release = r; }));
      const fetchSpy = vi.spyOn(global, 'fetch');
      let calls = 0;
      fetchSpy.mockImplementation(async () => (++calls <= 3 ? status(401) : ok()));
      const all = Promise.allSettled([client.getMyTrips(), client.getMe(), client.getTrip('1')]);
      await vi.waitFor(() => expect(revalidate).toHaveBeenCalledTimes(1));
      release(true);
      const results = await all;
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(6);
      expect(notice).not.toHaveBeenCalled();
      expect(login).not.toHaveBeenCalled();
    });

    it('persistent 401s: one revalidation, one retry each, notice shown, no redirect', async () => {
      const { client, revalidate, notice, login } = await load();
      const fetchSpy = answers(() => status(401));
      const results = await Promise.allSettled([client.getMyTrips(), client.getMe(), client.getTrip('1')]);
      expect(results.every((r) => r.status === 'rejected')).toBe(true);
      expect(revalidate).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(6);
      expect(login).not.toHaveBeenCalled();
      expect(notice).toHaveBeenCalled();
    });

    it('a later, separate burst may revalidate again (the shared promise is cleared)', async () => {
      const { client, revalidate } = await load();
      answers(() => status(401), () => ok(), () => status(401), () => ok());
      await client.getMyTrips();
      await client.getMyTrips();
      expect(revalidate).toHaveBeenCalledTimes(2);
    });
  });

  describe('session gone or Keycloak unreachable', () => {
    it('revalidation says the session is gone: notice, no retry, no redirect', async () => {
      const { client, revalidate, notice, login } = await load();
      const kc = await import('@/auth/keycloak');
      vi.mocked(kc.getAuthStatus).mockReturnValue('anonymous'); // Keycloak refused the refresh: onAuthLogout already ended it
      revalidate.mockResolvedValueOnce(false);
      const fetchSpy = answers(() => status(401));
      await expect(client.getMyTrips()).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(notice).toHaveBeenCalledTimes(1);
      expect(login).not.toHaveBeenCalled();
    });

    it('revalidation throws (network error): the doubt notice, NOT "session ended"; a clean ApiError(401), no redirect, the session is not ended locally', async () => {
      const { client, revalidate, notice, doubt, login, expire } = await load();
      revalidate.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const fetchSpy = answers(() => status(401));
      await expect(client.getMyTrips()).rejects.toMatchObject({ status: 401 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      // Invariant: "Your session ended" never shows while the page still says signed in.
      expect(notice).not.toHaveBeenCalled();
      expect(doubt).toHaveBeenCalledTimes(1);
      expect(login).not.toHaveBeenCalled();
      // Keycloak could not even be asked: that proves nothing about the session (it must not turn the page into a guest's).
      expect(expire).not.toHaveBeenCalled();
    });

    it('revalidation says the session is gone: the page is a guest\'s (expireSession) and the notice shows', async () => {
      const { client, revalidate, expire } = await load();
      const kc = await import('@/auth/keycloak');
      vi.mocked(kc.getAuthStatus).mockReturnValue('anonymous'); // Keycloak refused the refresh: onAuthLogout already ended it
      revalidate.mockResolvedValueOnce(false);
      answers(() => status(401));
      await client.getMyTrips().catch(() => undefined);
      expect(expire).toHaveBeenCalledTimes(1);
    });

    it('a network error on the retry surfaces as that error, not as a session problem', async () => {
      const { client, notice, login } = await load();
      let calls = 0;
      vi.spyOn(global, 'fetch').mockImplementation(async () => {
        if (++calls === 1) return status(401);
        throw new TypeError('Failed to fetch');
      });
      await expect(client.getMyTrips()).rejects.toBeInstanceOf(TypeError);
      expect(notice).not.toHaveBeenCalled();
      expect(login).not.toHaveBeenCalled();
    });

    it('after a failed revalidation the next burst revalidates again (no stuck promise)', async () => {
      const { client, revalidate } = await load();
      revalidate.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      answers(() => status(401), () => status(401), () => ok());
      await client.getMyTrips().catch(() => undefined);
      await expect(client.getMyTrips()).resolves.toEqual([]);
      expect(revalidate).toHaveBeenCalledTimes(2);
    });
  });

  describe('which requests count', () => {
    it('a public (auth:false) 401 neither revalidates nor shows the notice', async () => {
      const { client, revalidate, notice, login } = await load();
      const fetchSpy = answers(() => status(401));
      await expect(client.getPublicTrip('abc')).rejects.toMatchObject({ status: 401 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(revalidate).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
      expect(login).not.toHaveBeenCalled();
    });

    it.each([400, 403, 404, 409, 422, 429, 500, 502, 503])('%i is untouched: no revalidation, no notice, no retry', async (code) => {
      const { client, revalidate, notice, login } = await load();
      const fetchSpy = answers(() => status(code, { success: false, code: 'boom' }));
      await expect(client.getMyTrips()).rejects.toMatchObject({ status: code, code: 'boom' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(revalidate).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
      expect(login).not.toHaveBeenCalled();
    });

    it('a 403 does not clear the persistent-rejection latch', async () => {
      const { client, revalidate } = await load();
      answers(() => status(401), () => status(401), () => status(403), () => status(401));
      await client.getMyTrips().catch(() => undefined);
      await client.getMyTrips().catch(() => undefined);
      await client.getMyTrips().catch(() => undefined);
      expect(revalidate).toHaveBeenCalledTimes(1);
    });
  });
});

describe('request() non-401 error handling', () => {
  beforeEach(() => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: false, code: 'not_found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws ApiError with status and code from response', async () => {
    vi.resetModules();
    const client = await import('@/api/client');
    const p = client.getMyTrips();
    await expect(p).rejects.toBeInstanceOf(client.ApiError);
    await expect(p).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });
});

describe('request() 422 validation errors', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const answer = (status: number, body: unknown): void => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
    );
  };

  it('carries the server issues on the ApiError', async () => {
    answer(422, {
      success: false, error: 'Validation failed', code: 'validation_error',
      issues: [{ path: 'start_date', message: 'Invalid date' }],
    });
    vi.resetModules();
    const client = await import('@/api/client');
    await expect(client.createTrip({ name: 'x' })).rejects.toMatchObject({
      name: 'ApiError', status: 422, code: 'validation_error',
      issues: [{ path: 'start_date', message: 'Invalid date' }],
    });
  });

  it('issues is an empty list when the body has none or is not JSON', async () => {
    answer(422, { success: false, error: 'Validation failed' });
    vi.resetModules();
    const client = await import('@/api/client');
    await expect(client.createTrip({ name: 'x' })).rejects.toMatchObject({ status: 422, issues: [] });
    vi.spyOn(global, 'fetch').mockResolvedValue(new Response('oops', { status: 422 }));
    await expect(client.createTrip({ name: 'x' })).rejects.toMatchObject({ status: 422, issues: [] });
  });

  it('ignores an issues value that is not a list', async () => {
    answer(422, { success: false, issues: 'nope' });
    vi.resetModules();
    const client = await import('@/api/client');
    await expect(client.createTrip({ name: 'x' })).rejects.toMatchObject({ issues: [] });
  });
});

describe('getHotel() (BUG-04)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns null when the destination has no hotel (404 hotel_not_found)', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: 'Hotel not found', code: 'hotel_not_found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { getHotel } = await import('@/api/client');
    await expect(getHotel('1', '2')).resolves.toBeNull();
  });

  // Review N1: after SEC-22 a 404 also means the destination/trip is gone or
  // not the user's. The editor must show an error, not an empty hotel form.
  it.each([
    ['destination gone or foreign', { success: false, error: 'Destination not found' }],
    ['generic 404', { success: false, error: 'Not found' }],
    ['non-JSON 404', null],
  ])('throws ApiError(404) for %s', async (_label, body) => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(body === null ? '<html>404</html>' : JSON.stringify(body), { status: 404 }),
    );
    const { getHotel } = await import('@/api/client');
    await expect(getHotel('1', '2')).rejects.toMatchObject({ name: 'ApiError', status: 404 });
  });

  it('returns the hotel on 200', async () => {
    const hotel = { id: '9', name: 'Hotel X', lat: 1, lng: 2, check_in_date: null, check_out_date: null };
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: hotel }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { getHotel } = await import('@/api/client');
    await expect(getHotel('1', '2')).resolves.toMatchObject({ id: '9', name: 'Hotel X' });
  });

  it('still throws on other errors (e.g. 500)', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: false }), { status: 500 }),
    );
    const { getHotel } = await import('@/api/client');
    await expect(getHotel('1', '2')).rejects.toMatchObject({ name: 'ApiError', status: 500 });
  });
});
