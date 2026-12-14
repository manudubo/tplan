// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OPTIONAL_ENV, unsetEnvDefines } from '../build/optionalEnv';

/**
 * Build switches are read as `import.meta.env.VITE_NAME` (dot form). The bracket form `import.meta.env['VITE_NAME']` is not
 * replaced by the bundler, so every chunk that read one kept a copy of the whole env object (about 120 B gzip each).
 */

const SRC = path.resolve(__dirname, '../src');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : /\.ts$/.test(e.name) ? [path.join(dir, e.name)] : []));
}

const sources = walk(SRC).map((file) => fs.readFileSync(file, 'utf8'));

describe('build switches (import.meta.env.VITE_*)', () => {
  it('are read in the dot form in src/', () => {
    const bracket = sources.filter((text) => /import\.meta\.env\[\s*['"]VITE_/.test(text));
    expect(bracket).toHaveLength(0);
  });

  it('are listed in build/optionalEnv.ts, no more and no fewer', () => {
    const used = new Set<string>();
    for (const text of sources) for (const m of text.matchAll(/import\.meta\.env\.(VITE_[A-Z0-9_]+)/g)) used.add(m[1]!);
    expect([...used].sort()).toEqual([...OPTIONAL_ENV].sort());
  });

  it('defines only the switches the build was not given (a given one is left to Vite, empty string included)', () => {
    const none = unsetEnvDefines({});
    expect(Object.keys(none)).toHaveLength(OPTIONAL_ENV.length);
    expect(none['import.meta.env.VITE_FEATURE_TODAY']).toBe('undefined');
    const some = unsetEnvDefines({ VITE_FEATURE_TODAY: 'false', VITE_API_URL: '', VITE_UNRELATED: 'x' });
    expect(some['import.meta.env.VITE_FEATURE_TODAY']).toBeUndefined();
    expect(some['import.meta.env.VITE_API_URL']).toBeUndefined();
    expect(some['import.meta.env.VITE_SPANISH_UI']).toBe('undefined');
    expect(Object.keys(some)).toHaveLength(OPTIONAL_ENV.length - 2);
  });
});
