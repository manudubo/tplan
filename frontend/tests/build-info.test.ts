// @vitest-environment node
// Deployed commit (audit 2026-12-12, annex 14): every build writes version.json with the commit it was
// built from, the service worker never caches it, and the self-hosted images get the commit as a build arg.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { execFileSync } from 'child_process';
import vm from 'vm';
import { buildInfoPlugin, normalizeCommit, resolveCommit, versionJson, VERSION_FILE } from '../build/buildInfoPlugin';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
const repo = (p: string) => readFileSync(resolve(__dirname, '..', '..', p), 'utf8');

describe('build info: the commit', () => {
  it('accepts 7 to 40 hex characters and nothing else', () => {
    expect(normalizeCommit(SHA)).toBe(SHA);
    expect(normalizeCommit(` ${SHA.toUpperCase()}\n`)).toBe(SHA);
    expect(normalizeCommit('abc1234')).toBe('abc1234');
    for (const bad of ['', 'abc12', 'main', `${SHA}0`, '<script>', 'v1.2.3', undefined, null]) {
      expect(normalizeCommit(bad)).toBeNull();
    }
  });

  it('takes APP_COMMIT first, then GITHUB_SHA, then git, else "unknown"', () => {
    const git = () => `${OTHER}\n`;
    expect(resolveCommit({ APP_COMMIT: SHA, GITHUB_SHA: OTHER }, git)).toBe(SHA);
    expect(resolveCommit({ APP_COMMIT: 'not-a-sha', GITHUB_SHA: SHA }, git)).toBe(SHA);
    expect(resolveCommit({}, git)).toBe(OTHER);
    expect(resolveCommit({}, () => null)).toBe('unknown');
  });

  it('writes only the commit, so the same commit builds the same file', () => {
    expect(versionJson(SHA)).toBe(`{"commit":"${SHA}"}\n`);
  });

  it('emits dist/version.json in a build', () => {
    const plugin = buildInfoPlugin({ APP_COMMIT: SHA }, () => null);
    expect(plugin.apply).toBe('build');
    const emitFile = vi.fn();
    (plugin.generateBundle as unknown as (this: unknown) => void).call({ emitFile });
    expect(emitFile).toHaveBeenCalledWith({ type: 'asset', fileName: VERSION_FILE, source: versionJson(SHA) });
  });

  it('is registered in vite.config.ts', () => {
    expect(readFileSync(resolve(__dirname, '../vite.config.ts'), 'utf8')).toMatch(/buildInfoPlugin\(\)/);
  });
});

describe('service worker and version.json', () => {
  const SRC = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8').replace(/__BUILD_VERSION__/g, 'v1');
  function dispatch(url: string) {
    const listeners: Record<string, (e: unknown) => void> = {};
    vm.runInNewContext(SRC, {
      self: { addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn), skipWaiting() {}, clients: { claim() {} }, location: { href: 'https://x.test/PruebaMapJapan/sw.js' } },
      caches: { open: async () => ({ put: async () => undefined }), match: async () => undefined, keys: async () => [], delete: async () => true },
      fetch: vi.fn(async () => ({ ok: true, type: 'basic', clone: () => ({}) })),
      console,
      URL,
      Promise,
    });
    const respondWith = vi.fn();
    listeners['fetch']!({ request: { url, method: 'GET', mode: 'cors', headers: new Headers() }, respondWith });
    return respondWith;
  }

  it('leaves version.json to the network, on Pages and on the self-hosted root', () => {
    expect(dispatch('https://x.test/PruebaMapJapan/version.json')).not.toHaveBeenCalled();
    expect(dispatch('https://x.test/version.json')).not.toHaveBeenCalled();
  });

  it('still answers an ordinary asset', () => {
    expect(dispatch('https://x.test/PruebaMapJapan/assets/app.js')).toHaveBeenCalledTimes(1);
  });
});

describe('self-hosted images carry the commit', () => {
  it('the proxy image writes version.json after the build and the compression, from APP_COMMIT', () => {
    const dockerfile = repo('deploy/selfhost/frontend/Dockerfile');
    const arg = dockerfile.indexOf('ARG APP_COMMIT=');
    expect(arg).toBeGreaterThan(dockerfile.indexOf('RUN node frontend/build/precompress.mjs'));
    expect(arg).toBeGreaterThan(dockerfile.indexOf('vite build'));
    expect(dockerfile).toMatch(/RUN node frontend\/build\/versionFile\.mjs frontend\/dist "\$\{APP_COMMIT\}"/);
    expect(repo('deploy/selfhost/docker-compose.frontend.yml')).toMatch(/APP_COMMIT: \$\{APP_COMMIT:-\}/);
  });

  it('versionFile.mjs writes the commit, or "unknown" for anything else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'version-'));
    try {
      const run = (commit: string) => {
        execFileSync(process.execPath, [resolve(__dirname, '../build/versionFile.mjs'), dir, commit], { stdio: 'pipe' });
        return readFileSync(join(dir, VERSION_FILE), 'utf8');
      };
      expect(run(SHA)).toBe(versionJson(SHA));
      expect(run('')).toBe('{"commit":"unknown"}\n');
      expect(run('"; rm -rf /')).toBe('{"commit":"unknown"}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the backend image is labelled with the commit and deploy.sh sets it from git', () => {
    const dockerfile = repo('deploy/selfhost/backend/Dockerfile');
    expect(dockerfile).toMatch(/org\.opencontainers\.image\.revision=\$\{APP_COMMIT\}/);
    expect(repo('deploy/selfhost/docker-compose.prod.yml')).toMatch(/APP_COMMIT: \$\{APP_COMMIT:-\}/);
    expect(repo('deploy/selfhost/scripts/deploy.sh')).toMatch(/export APP_COMMIT=/);
  });
});
