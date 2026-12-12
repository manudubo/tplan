// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/auth/keycloak', () => ({ getToken: vi.fn(async () => 'tok'), isAuthenticated: () => true, login: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

const cand = (name: string, lat?: number, lng?: number) => ({ name, lat, lng, description: `${name} description`, imageUrl: null });

async function load() {
  return import('@/modules/suggestions');
}

describe('normalizePlaceName', () => {
  it('ignores case, accents, punctuation and extra spaces', async () => {
    const { normalizePlaceName } = await load();
    expect(normalizePlaceName('  Kōkyo  (Imperial Palace) ')).toBe('kokyo imperial palace');
    expect(normalizePlaceName('Sagrada Família')).toBe(normalizePlaceName('sagrada familia'));
    expect(normalizePlaceName('Tōdai-ji')).toBe('todai ji');
    expect(normalizePlaceName('')).toBe('');
  });

  it('keeps non-Latin names distinguishable', async () => {
    const { normalizePlaceName } = await load();
    expect(normalizePlaceName('金閣寺')).toBe('金閣寺');
    expect(normalizePlaceName('金閣寺')).not.toBe(normalizePlaceName('銀閣寺'));
  });
});

describe('isSamePlace', () => {
  it('matches by normalised name even when the coordinates differ', async () => {
    const { isSamePlace } = await load();
    expect(isSamePlace({ name: 'Parque del Retiro', lat: 40.41, lng: -3.68 }, { name: 'parque del  RETIRO', lat: 41, lng: -4 })).toBe(true);
  });

  it('matches by distance within 150 m even when the names differ', async () => {
    const { isSamePlace } = await load();
    expect(isSamePlace({ name: 'Templo Senso-ji', lat: 35.7148, lng: 139.7967 }, { name: 'Asakusa Kannon', lat: 35.7152, lng: 139.7968 })).toBe(true);
  });

  it('does not match different names that are further than 150 m apart', async () => {
    const { isSamePlace } = await load();
    expect(isSamePlace({ name: 'A', lat: 35.7148, lng: 139.7967 }, { name: 'B', lat: 35.7168, lng: 139.7967 })).toBe(false);
  });

  it('a place without coordinates can only match by name; blank names never match', async () => {
    const { isSamePlace } = await load();
    expect(isSamePlace({ name: 'Tapas' }, { name: 'Other', lat: 1, lng: 1 })).toBe(false);
    expect(isSamePlace({ name: 'Tapas' }, { name: 'tapas' })).toBe(true);
    expect(isSamePlace({ name: '' }, { name: '  ' })).toBe(false);
    expect(isSamePlace({ name: '!!!' }, { name: '???' })).toBe(false);
  });
});

describe('pickSuggestions', () => {
  const ten = Array.from({ length: 10 }, (_, i) => cand(`Place ${String.fromCharCode(65 + i)}`, 35 + i * 0.1, 139));

  it('shows exactly three when at least three candidates exist', async () => {
    const { pickSuggestions } = await load();
    expect(pickSuggestions(ten, [])).toHaveLength(3);
    expect(pickSuggestions(ten.slice(0, 3), [])).toHaveLength(3);
    expect(pickSuggestions(ten, []).map((c) => c.name)).toEqual(['Place A', 'Place B', 'Place C']);
  });

  it('shows what is left when fewer than three remain, and nothing when none do', async () => {
    const { pickSuggestions } = await load();
    expect(pickSuggestions(ten.slice(0, 2), [])).toHaveLength(2);
    expect(pickSuggestions([], [])).toEqual([]);
  });

  it('an added place is replaced by the next candidate, keeping three cards', async () => {
    const { pickSuggestions } = await load();
    const before = pickSuggestions(ten, []);
    const after = pickSuggestions(ten, [{ name: before[0]!.name, lat: before[0]!.lat, lng: before[0]!.lng }]);
    expect(after.map((c) => c.name)).toEqual(['Place B', 'Place C', 'Place D']);
  });

  it('never suggests a place already in the itinerary: by name across all days, by 150 m, accents and case ignored', async () => {
    const { pickSuggestions } = await load();
    const existing = [
      { name: 'PLACE A' },
      { name: 'Something else', lat: ten[1]!.lat, lng: ten[1]!.lng },
      { name: 'Place c!' },
    ];
    expect(pickSuggestions(ten, existing).map((c) => c.name)).toEqual(['Place D', 'Place E', 'Place F']);
  });

  it('does not offer the same place twice when the upstream lists it under two names', async () => {
    const { pickSuggestions } = await load();
    const dup = [cand('Senso-ji', 35.7148, 139.7967), cand('Asakusa Kannon Temple', 35.7149, 139.7968), cand('Meiji Shrine', 35.6764, 139.6993), cand('Ueno Park', 35.7156, 139.7745), cand('Skytree', 35.7101, 139.8107)];
    expect(pickSuggestions(dup, []).map((c) => c.name)).toEqual(['Senso-ji', 'Meiji Shrine', 'Ueno Park']);
  });

  it('skips candidates with no usable name', async () => {
    const { pickSuggestions } = await load();
    expect(pickSuggestions([cand(''), cand('   '), cand('Real', 1, 1), cand('Real 2', 2, 2), cand('Real 3', 3, 3)], []).map((c) => c.name)).toEqual(['Real', 'Real 2', 'Real 3']);
  });

  it('honours another count', async () => {
    const { pickSuggestions } = await load();
    expect(pickSuggestions(ten, [], 5)).toHaveLength(5);
  });

  it('exposes the rules as named constants', async () => {
    const { SUGGESTIONS_SHOWN, SAME_PLACE_KM } = await load();
    expect(SUGGESTIONS_SHOWN).toBe(3);
    expect(SAME_PLACE_KM).toBe(0.15);
  });
});

describe('fetchSuggestionCandidates', () => {
  const dest = { lat: 35.0116, lng: 135.7681, city: 'Kyoto' };

  async function run(response: Response | Error) {
    vi.stubEnv('VITE_API_URL', 'https://api.example.org/api');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { if (response instanceof Error) throw response; return response; });
    const { fetchSuggestionCandidates } = await load();
    return { out: await fetchSuggestionCandidates(dest), fetchSpy };
  }

  it('asks the API for the stop coordinates with the bearer token and returns the candidates', async () => {
    const body = [cand('Kinkaku-ji', 35.03, 135.72), { name: 'No coordinates' }];
    const { out, fetchSpy } = await run(new Response(JSON.stringify(body), { status: 200 }));
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const u = new URL(url);
    expect(u.pathname).toBe('/api/suggestions');
    expect(u.searchParams.get('lat')).toBe('35.0116');
    expect(u.searchParams.get('lng')).toBe('135.7681');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok');
    expect(out?.map((c) => c.name)).toEqual(['Kinkaku-ji', 'No coordinates']);
  });

  it.each([
    ['an HTTP error', new Response('x', { status: 500 })],
    ['a rate limit', new Response('x', { status: 429 })],
    ['a body that is not a list', new Response('{"error":"x"}', { status: 200 })],
    ['a body that is not JSON', new Response('<html>', { status: 200 })],
    ['a network failure', new Error('offline')],
  ])('%s -> null, so the panel is hidden', async (_l, response) => {
    expect((await run(response)).out).toBeNull();
  });

  it('an empty list is an answer, not a failure', async () => {
    expect((await run(new Response('[]', { status: 200 }))).out).toEqual([]);
  });

  it('drops malformed rows instead of failing', async () => {
    const { out } = await run(new Response(JSON.stringify([null, 3, { name: 7 }, { name: 'Ok', lat: 'x', lng: 1 }, cand('Good', 1, 2)]), { status: 200 }));
    expect(out?.map((c) => c.name)).toEqual(['Ok', 'Good']);
    expect(out?.[0]).toMatchObject({ name: 'Ok', lat: undefined, lng: undefined });
  });

  it('a stop without coordinates asks nothing', async () => {
    vi.stubEnv('VITE_API_URL', 'https://api.example.org/api');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { fetchSuggestionCandidates } = await load();
    expect(await fetchSuggestionCandidates({ lat: null, lng: null, city: 'x' })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
