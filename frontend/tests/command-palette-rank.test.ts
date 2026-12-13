// Command palette: matching, ranking, the arrow-key rule, the command list and the search fallback (pure logic, no DOM).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextActiveIndex, normalize, rankCommands, scoreCommand, type PaletteCommand } from '@/modules/commandPalette/rank';
import { buildCommands, searchFallback, type PaletteEnv } from '@/modules/commandPalette/commands';
import { __resetLocaleForTests, setLocale } from '@/i18n/locale';

afterEach(() => __resetLocaleForTests());

const cmd = (label: string, keywords = ''): Pick<PaletteCommand, 'label' | 'keywords'> => ({ label, keywords });

describe('normalize', () => {
  it('drops case, accents and extra spaces', () => {
    expect(normalize('  Español   Ñandú ')).toBe('espanol nandu');
  });
});

describe('scoreCommand and rankCommands', () => {
  it('scores a label start above a word start above a substring above a keyword', () => {
    const start = scoreCommand(cmd('New trip'), 'new');
    const word = scoreCommand(cmd('Go to New trip'), 'new');
    const inside = scoreCommand(cmd('Renewal'), 'new');
    const keyword = scoreCommand(cmd('Create', 'new start'), 'new');
    expect(start).toBeGreaterThan(word);
    expect(word).toBeGreaterThan(inside);
    expect(inside).toBeGreaterThan(keyword);
    expect(keyword).toBeGreaterThan(0);
  });

  it('needs every typed word to match, in any order', () => {
    expect(scoreCommand(cmd('Theme: Dark'), 'dark theme')).toBeGreaterThan(0);
    expect(scoreCommand(cmd('Theme: Dark'), 'dark profile')).toBe(0);
  });

  it('matches without accents and with aliases', () => {
    expect(scoreCommand(cmd('Idioma: Español'), 'espanol')).toBeGreaterThan(0);
    expect(scoreCommand(cmd('Go to My trips', 'dashboard home'), 'dashb')).toBeGreaterThan(0);
  });

  it('returns everything in declared order for an empty query', () => {
    const list = [cmd('B'), cmd('A'), cmd('C')];
    expect(rankCommands(list, '   ')).toEqual(list);
  });

  it('puts the best match first and keeps declared order on equal scores', () => {
    const a = cmd('Go to Kyoto');
    const b = cmd('Kyoto overview');
    const c = cmd('Go to Kyoto station');
    expect(rankCommands([a, b, c], 'kyoto')).toEqual([b, a, c]);
  });

  it('drops commands that do not match', () => {
    expect(rankCommands([cmd('New trip'), cmd('Profile')], 'zzz')).toEqual([]);
  });
});

describe('nextActiveIndex', () => {
  it('moves down and up, wrapping at both ends', () => {
    expect(nextActiveIndex(0, 3, 'ArrowDown')).toBe(1);
    expect(nextActiveIndex(2, 3, 'ArrowDown')).toBe(0);
    expect(nextActiveIndex(1, 3, 'ArrowUp')).toBe(0);
    expect(nextActiveIndex(0, 3, 'ArrowUp')).toBe(2);
  });
  it('starts at an end when nothing is highlighted', () => {
    expect(nextActiveIndex(-1, 3, 'ArrowDown')).toBe(0);
    expect(nextActiveIndex(-1, 3, 'ArrowUp')).toBe(2);
  });
  it('highlights nothing in an empty list, and ignores other keys', () => {
    expect(nextActiveIndex(0, 0, 'ArrowDown')).toBe(-1);
    expect(nextActiveIndex(0, 3, 'Enter')).toBeNull();
    expect(nextActiveIndex(0, 3, 'Home')).toBeNull();
    expect(nextActiveIndex(0, 3, 'a')).toBeNull();
  });
});

function fakeEnv(over: Partial<PaletteEnv> = {}): PaletteEnv & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    goTo: (f) => calls.push(`go:${f}`),
    newTrip: () => calls.push('new'),
    themePreference: () => 'system',
    setTheme: (p) => calls.push(`theme:${p}`),
    locale: () => 'en',
    languagesAvailable: true,
    setLocale: (l) => calls.push(`locale:${l}`),
    trip: () => null,
    search: (q) => calls.push(`search:${q}`),
    ...over,
  };
}

describe('buildCommands', () => {
  it('offers navigation, theme and language commands, no data changes', () => {
    const env = fakeEnv();
    const list = buildCommands(env);
    expect(list.map((c) => c.id)).toEqual([
      'trips', 'new-trip', 'profile', 'theme-light', 'theme-dark', 'theme-system', 'language-en', 'language-es',
    ]);
    expect(list.some((c) => /sign out|delete|remove/i.test(c.label))).toBe(false);
  });

  it('runs each command through the env', () => {
    const env = fakeEnv();
    for (const c of buildCommands(env)) c.run();
    expect(env.calls).toEqual([
      'go:dashboard.html', 'new', 'go:profile.html', 'theme:light', 'theme:dark', 'theme:system', 'locale:en', 'locale:es',
    ]);
  });

  it('marks the current theme and language, in words', () => {
    const list = buildCommands(fakeEnv({ themePreference: () => 'dark', locale: () => 'es' }));
    expect(list.filter((c) => c.hint).map((c) => c.id)).toEqual(['theme-dark', 'language-es']);
    expect(list.find((c) => c.id === 'theme-dark')?.hint).toBe('Current');
  });

  it('leaves the language commands out when the build has one language', () => {
    expect(buildCommands(fakeEnv({ languagesAvailable: false })).some((c) => c.id.startsWith('language-'))).toBe(false);
  });

  it('adds the open trip overview and stops only when the trip is loaded', () => {
    const go = vi.fn();
    const env = fakeEnv({
      trip: () => ({ go, targets: [{ label: '', index: null }, { label: 'Tokyo', index: 0 }, { label: 'Kyoto', index: 1 }] }),
    });
    const list = buildCommands(env);
    expect(list.map((c) => c.label)).toEqual(expect.arrayContaining(['Trip overview', 'Go to Tokyo', 'Go to Kyoto']));
    list.find((c) => c.id === 'trip-stop-1')?.run();
    list.find((c) => c.id === 'trip-overview')?.run();
    expect(go.mock.calls).toEqual([[1], [null]]);
    expect(rankCommands(list, 'kyoto')[0]?.id).toBe('trip-stop-1');
  });

  it('speaks Spanish with the aliases of both languages', () => {
    setLocale('es');
    const list = buildCommands(fakeEnv());
    expect(list[0]?.label).toBe('Ir a Mis viajes');
    expect(rankCommands(list, 'oscuro')[0]?.id).toBe('theme-dark');
    expect(rankCommands(list, 'espanol')[0]?.id).toBe('language-es');
  });
});

describe('searchFallback', () => {
  it('hands the trimmed query to the global search', () => {
    const env = fakeEnv();
    const c = searchFallback('  ramen  ', env);
    expect(c.label).toBe('Search places and notes for "ramen"');
    c.run();
    expect(env.calls).toEqual(['search:ramen']);
  });
});
