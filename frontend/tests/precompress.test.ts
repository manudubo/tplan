// @vitest-environment node
// Build and delivery (package Q): the pre-compression step and the static shape of the delivery config.
// The real Caddy behaviour (which sidecar answers which Accept-Encoding) is exercised by
// deploy/selfhost/tests/frontend-static.test.sh, which needs a caddy binary; this file needs none and
// pins what can be pinned statically: the sidecars decode to the originals, nothing is touched or
// doubled, and the Caddy file and the Dockerfile still agree with each other.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { COMPRESSIBLE, MIN_BYTES, precompressDir } from '../build/precompress.mjs';

const ROOT = path.resolve(__dirname, '../..');
const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fakeDist(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precompress-'));
  tmp.push(dir);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets/app-Ab12Cd34.js'), 'export const a = "x";\n'.repeat(400));
  fs.writeFileSync(path.join(dir, 'assets/app-Ef56Gh78.css'), 'body{color:red}\n'.repeat(300));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>t</title>\n'.repeat(50));
  fs.writeFileSync(path.join(dir, 'sw.js'), "self.addEventListener('fetch',()=>{});\n".repeat(20));
  fs.writeFileSync(path.join(dir, 'tiny.js'), 'x'.repeat(MIN_BYTES - 1));
  fs.writeFileSync(path.join(dir, 'assets/hero.avif'), Buffer.alloc(5000, 7));
  fs.writeFileSync(path.join(dir, 'assets/inter.woff2'), Buffer.alloc(5000, 9));
  return dir;
}

describe('precompress', () => {
  it('writes .br and .gz sidecars that decode to the original bytes', () => {
    const dir = fakeDist();
    precompressDir(dir);
    for (const f of ['assets/app-Ab12Cd34.js', 'assets/app-Ef56Gh78.css', 'index.html', 'sw.js']) {
      const original = fs.readFileSync(path.join(dir, f));
      expect(zlib.brotliDecompressSync(fs.readFileSync(path.join(dir, f + '.br'))).equals(original), `${f}.br`).toBe(true);
      expect(zlib.gunzipSync(fs.readFileSync(path.join(dir, f + '.gz'))).equals(original), `${f}.gz`).toBe(true);
      expect(fs.statSync(path.join(dir, f + '.br')).size).toBeLessThan(original.length);
    }
  });

  it('writes a .zst sidecar when this Node can (22.15+) and it decodes to the original', () => {
    const dir = fakeDist();
    precompressDir(dir);
    const hasZstd = typeof (zlib as unknown as { zstdCompressSync?: unknown }).zstdCompressSync === 'function';
    const sidecar = path.join(dir, 'assets/app-Ab12Cd34.js.zst');
    expect(fs.existsSync(sidecar)).toBe(hasZstd);
    if (hasZstd) {
      const decode = (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync;
      expect(decode(fs.readFileSync(sidecar)).equals(fs.readFileSync(path.join(dir, 'assets/app-Ab12Cd34.js')))).toBe(true);
    }
  });

  it('leaves the originals untouched and skips images, fonts and files under the minimum size', () => {
    const dir = fakeDist();
    const before = fs.readFileSync(path.join(dir, 'assets/app-Ab12Cd34.js'));
    precompressDir(dir);
    expect(fs.readFileSync(path.join(dir, 'assets/app-Ab12Cd34.js')).equals(before)).toBe(true);
    for (const f of ['assets/hero.avif', 'assets/inter.woff2', 'tiny.js']) {
      expect(fs.existsSync(path.join(dir, f + '.br')), f).toBe(false);
      expect(fs.existsSync(path.join(dir, f + '.gz')), f).toBe(false);
    }
    expect(COMPRESSIBLE.has('.avif')).toBe(false);
    expect(COMPRESSIBLE.has('.woff2')).toBe(false);
  });

  it('is idempotent: a second run does not compress the sidecars', () => {
    const dir = fakeDist();
    precompressDir(dir);
    const first = fs.readdirSync(path.join(dir, 'assets')).sort();
    precompressDir(dir);
    expect(fs.readdirSync(path.join(dir, 'assets')).sort()).toEqual(first);
    expect(first.some((f) => /\.(br|gz|zst)\.(br|gz|zst)$/.test(f))).toBe(false);
  });

  it('writes nothing for a file that does not shrink', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precompress-'));
    tmp.push(dir);
    fs.writeFileSync(path.join(dir, 'random.js'), crypto.randomBytes(2000));
    expect(precompressDir(dir)).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(['random.js']);
  });
});

describe('delivery config (static)', () => {
  const caddy = fs.readFileSync(path.join(ROOT, 'deploy/selfhost/caddy/frontend-selfhost.caddy'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(ROOT, 'deploy/selfhost/frontend/Dockerfile'), 'utf8');
  const dockerignore = fs.readFileSync(path.join(ROOT, 'deploy/selfhost/frontend/Dockerfile.dockerignore'), 'utf8');

  it('Caddy serves pre-compressed sidecars from file_server, br first, and keeps encode as the fallback', () => {
    const fileServer = /file_server\s*\{[^}]*\}/.exec(caddy)?.[0] ?? '';
    expect(fileServer).toMatch(/^\s*precompressed br zstd gzip\s*$/m);
    expect(caddy).toMatch(/^\s*encode zstd gzip\s*$/m);
    expect(caddy).toMatch(/disable_canonical_uris/);
  });

  it('the image build pre-compresses after vite build, and the script is in the Docker context', () => {
    const build = dockerfile.indexOf('vite build');
    const compress = dockerfile.indexOf('node frontend/build/precompress.mjs frontend/dist');
    expect(build).toBeGreaterThan(-1);
    expect(compress).toBeGreaterThan(build);
    expect(dockerignore).toMatch(/^!frontend\/build\/\*\*$/m);
  });

  it('GitHub Pages is not given sidecars: the Vite config never calls the pre-compression', () => {
    expect(fs.readFileSync(path.resolve(__dirname, '../vite.config.ts'), 'utf8')).not.toMatch(/precompress/);
    expect(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')).not.toMatch(/precompress/);
  });
});
