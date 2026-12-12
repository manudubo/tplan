// @vitest-environment node
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { VECTOR_TILE_PROVIDER, KEY_REQUIRED_TILE_HOSTS, vectorTileCspSources } from '@/data/tiles';
import { buildCsp } from '../build/cspPlugin';
import { OPTIONAL_ENV } from '../build/optionalEnv';
import { buildPalette, buildVectorStyle, mix, FORBIDDEN_SOURCE_LAYERS } from '@/modules/vectorStyle';

// V4-09: the MapLibre vector basemap is a flagged-off prototype. These tests keep it honest: nothing of it in the
// default policy or bundle, its host only where the flag puts it, and the calm style leaves out what made the stock
// raster noisy. (docs/design/ux-redesign-v4/V4-09-map.md)

const SRC = path.resolve(__dirname, '../src');
const DIST = path.resolve(__dirname, '../dist');
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const base = { apiUrl: undefined, keycloakUrl: undefined, target: 'build' as const };
const directive = (csp: string, name: string): string => csp.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';

describe('vector basemap: policy', () => {
  it('is absent from the default CSP', () => {
    expect(buildCsp(base)).not.toContain('openfreemap');
  });
  it('joins connect-src only (not img-src, not worker-src) when the build flag is on', () => {
    const csp = buildCsp({ ...base, vectorMap: true });
    for (const s of vectorTileCspSources()) expect(directive(csp, 'connect-src').split(' ')).toContain(s);
    expect(directive(csp, 'img-src')).not.toContain('openfreemap');
    expect(directive(csp, 'worker-src')).toBe("worker-src 'self'");
    expect(directive(csp, 'script-src')).not.toContain('blob:');
  });
  it('uses a keyless host and a bare https origin', () => {
    for (const h of VECTOR_TILE_PROVIDER.hosts) for (const banned of KEY_REQUIRED_TILE_HOSTS) expect(h === banned || h.endsWith(`.${banned}`)).toBe(false);
    expect(VECTOR_TILE_PROVIDER.tilejson).toMatch(/^https:\/\/tiles\.openfreemap\.org\//);
    expect(VECTOR_TILE_PROVIDER.tilejson + VECTOR_TILE_PROVIDER.glyphs).not.toMatch(/key|token|access/i);
  });
  it('carries the OpenStreetMap, OpenMapTiles and OpenFreeMap credits', () => {
    const a = VECTOR_TILE_PROVIDER.attribution;
    expect(a).toContain('OpenStreetMap');
    expect(a).toContain('contributors');
    expect(a).toContain('OpenMapTiles');
    expect(a).toContain('OpenFreeMap');
  });
  it('is never cached by the service worker', () => {
    const sw = fs.readFileSync(path.resolve(__dirname, '../public/sw.js'), 'utf8');
    const list = /NETWORK_ONLY_DOMAINS = \[([^\]]*)\]/.exec(sw)![1]!;
    for (const h of VECTOR_TILE_PROVIDER.hosts) expect(list).toContain(`'${h}'`);
  });
  it('the build switch is a declared optional env name', () => {
    expect(OPTIONAL_ENV).toContain('VITE_MAP_VECTOR');
  });
});

describe('vector basemap: zero cost when off', () => {
  const files = walk(SRC).filter((f) => f.endsWith('.ts'));
  it('nothing imports MapLibre or the vector module statically', () => {
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      const staticImports = text.split('\n').filter((l) => /^import\b/.test(l) && !/^import type\b/.test(l));
      const offending = staticImports.filter((l) => /maplibre-gl|\/vectorBasemap'/.test(l));
      if (path.basename(f) === 'vectorBasemap.ts') continue;
      expect(offending, f).toEqual([]);
    }
  });
  it('the only dynamic import sits behind the build constant and the ?map=vector switch', () => {
    const baseMap = fs.readFileSync(path.join(SRC, 'modules/baseMap.ts'), 'utf8');
    expect(baseMap).toMatch(/if \(import\.meta\.env\.VITE_MAP_VECTOR === '1' && .*get\('map'\) === 'vector'\) \{[\s\S]*?import\('\.\/vectorBasemap'\)/);
    const dynamic = files.filter((f) => /import\(['"][^'"]*vectorBasemap['"]\)/.test(fs.readFileSync(f, 'utf8')));
    expect(dynamic.map((f) => path.basename(f))).toEqual(['baseMap.ts']);
  });
  const built = fs.existsSync(path.join(DIST, 'assets'));
  (built && process.env['VITE_MAP_VECTOR'] !== '1' ? it : it.skip)('a default build has no MapLibre chunk and no OpenFreeMap host in any page', () => {
    const assets = fs.readdirSync(path.join(DIST, 'assets'));
    expect(assets.filter((a) => /maplibre|vectorBasemap/i.test(a))).toEqual([]);
    for (const page of fs.readdirSync(DIST).filter((f) => f.endsWith('.html'))) {
      expect(fs.readFileSync(path.join(DIST, page), 'utf8'), page).not.toContain('openfreemap');
    }
  });
});

describe('vector style: calm by construction', () => {
  const tok = { bg: '#f6f3ee', surface: '#fffdf9', text: '#14110f', accent: '#234a8f' };
  const style = buildVectorStyle(buildPalette(tok, false));
  const layers = style.layers as Array<{ id: string; type: string; 'source-layer'?: string; layout?: Record<string, unknown>; paint?: Record<string, unknown> }>;

  it('draws no road numbers, shields, POIs, house numbers, airports or peaks', () => {
    const used = new Set(layers.map((l) => l['source-layer']).filter(Boolean));
    for (const forbidden of FORBIDDEN_SOURCE_LAYERS) expect(used.has(forbidden)).toBe(false);
  });
  it('has few labels: place names only, Latin name first', () => {
    const labels = layers.filter((l) => l.type === 'symbol');
    expect(labels.length).toBeLessThanOrEqual(4);
    for (const l of labels) {
      expect(l['source-layer']).toBe('place');
      expect(JSON.stringify(l.layout?.['text-field'])).toBe(JSON.stringify(['coalesce', ['get', 'name_en'], ['get', 'name:latin'], ['get', 'name']]));
    }
  });
  it('uses no icons, so no sprite is fetched', () => {
    expect((style as { sprite?: string }).sprite).toBeUndefined();
    expect(layers.some((l) => l.layout && 'icon-image' in l.layout)).toBe(false);
  });
  it('takes every host from the one provider', () => {
    const text = JSON.stringify(style);
    const hosts = [...text.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map((m) => m[1]);
    expect(new Set(hosts)).toEqual(new Set(VECTOR_TILE_PROVIDER.hosts));
  });
  it('mixes tokens into a palette in both themes, and ignores a colour it cannot parse', () => {
    expect(mix('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mix('rgb(1,2,3)', '#ffffff', 0.5)).toBe('rgb(1,2,3)');
    const dark = buildPalette({ bg: '#121214', surface: '#1a1a1e', text: '#f3f0ea', accent: '#8fabe8' }, true);
    const light = buildPalette(tok, false);
    expect(dark.land).not.toBe(light.land);
    for (const c of Object.values(dark)) expect(c).toMatch(/^#[0-9a-f]{6}$/);
    // dark: a label is lighter than land; light: darker
    expect(parseInt(dark.label.slice(1), 16)).toBeGreaterThan(parseInt(dark.land.slice(1), 16));
    expect(parseInt(light.label.slice(1), 16)).toBeLessThan(parseInt(light.land.slice(1), 16));
  });
});
