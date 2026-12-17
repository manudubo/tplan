// @vitest-environment node
// Motion system (docs/design/MOTION-SYSTEM.md, audit 2026-12-12 "Sistema de motion"): every transition and animation of the
// frontend names a duration token (--jp-dur-*) instead of a raw time, moves only what the compositor moves for free
// (transform, translate, scale, rotate, opacity) or a cheap paint whose change is the point (colour, shadow), and
// prefers-reduced-motion sets every duration token near zero and the travel to nothing.
// A property outside those two families needs an entry in EXCEPTIONS with its reason, and the design note names it.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const FRONTEND = join(__dirname, '..');
const read = (rel: string): string => readFileSync(join(FRONTEND, rel), 'utf8');

/** Compositor-only: the default for every move. */
const COMPOSITOR = new Set(['opacity', 'transform', 'translate', 'scale', 'rotate']);
/** Cheap paints whose change is the point (hover and pressed colours); discrete switches that animate nothing. */
const PAINT = new Set(['color', 'background-color', 'border-color', 'outline-color', 'text-decoration-color', 'box-shadow', 'fill', 'stroke']);
const DISCRETE = new Set(['display', 'overlay', 'visibility', 'none']);

/**
 * The documented exceptions (docs/design/MOTION-SYSTEM.md, "Excepciones"): `file|property`, with the reason. A stale
 * entry fails the test too, so the list only holds what the CSS still does.
 */
const EXCEPTIONS: Record<string, string> = {
  'src/styles/trip-edit-sheet.css|height':
    'the anchored day sheet of the editor (prototype, ?layout=sheet) snaps between heights; its content reflows with it, a transform would stretch it',
  'src/styles/trip-edit-sheet.css|bottom':
    'the map attribution follows that sheet so it is never covered; Leaflet positions it with bottom',
};

interface Source { file: string; css: string }

function walk(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, ext, out);
    else if (ext.test(p)) out.push(p);
  }
  return out;
}

const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, ' ');

/** Every place the frontend writes CSS: stylesheets, the <style> of the HTML pages, and CSS kept in TS template strings. */
function sources(): Source[] {
  const out: Source[] = [];
  for (const p of [...walk(join(FRONTEND, 'src'), /\.css$/), ...walk(join(FRONTEND, 'dev'), /\.css$/)]) {
    out.push({ file: relative(FRONTEND, p), css: stripComments(readFileSync(p, 'utf8')) });
  }
  for (const f of readdirSync(FRONTEND).filter((n) => n.endsWith('.html'))) {
    const html = read(f);
    for (const m of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) out.push({ file: f, css: stripComments(m[1]!) });
  }
  for (const p of walk(join(FRONTEND, 'src'), /\.ts$/)) {
    const ts = readFileSync(p, 'utf8');
    if (!/(transition|animation)\s*:/.test(ts)) continue;
    // Template strings only: that is where the components keep their CSS.
    const css = [...ts.matchAll(/`([^`]*)`/g)].map((m) => m[1]!).filter((t) => /[{;]\s*$|\{[^}]*\}/m.test(t)).join('\n');
    out.push({ file: relative(FRONTEND, p), css: stripComments(css) });
  }
  return out;
}

interface Decl { file: string; prop: string; value: string }

function declarations(src: Source): Decl[] {
  const out: Decl[] = [];
  const re = /(?<![\w-])((?:transition|animation)(?:-duration|-delay|-property|-timing-function)?)\s*:\s*([^;{}`]+?)\s*(?=;|}|$)/gm;
  for (const m of src.css.matchAll(re)) {
    const value = m[2]!.replace(/!important/, '').trim();
    if (/^['"]/.test(value)) continue; // a TS object key, not CSS
    out.push({ file: src.file, prop: m[1]!, value });
  }
  return out;
}

/** Split on top-level commas and spaces (parentheses kept whole). */
function split(value: string, sep: ',' | ' '): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of value) {
    if (c === '(') depth += 1;
    if (c === ')') depth -= 1;
    if (depth === 0 && (sep === ',' ? c === ',' : /\s/.test(c))) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Raw times left once every var(...) is taken out; anything at or under 0.01 ms counts as zero. */
function rawTimes(value: string): string[] {
  let v = value;
  while (/var\([^()]*\)/.test(v)) v = v.replace(/var\([^()]*\)/g, ' ');
  return [...v.matchAll(/(?<![\w.-])(\d*\.?\d+)(ms|s)\b/g)]
    .filter((m) => (m[2] === 's' ? Number(m[1]) * 1000 : Number(m[1])) > 0.01)
    .map((m) => m[0]);
}

const NOT_A_PROPERTY = /^(ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end|allow-discrete|normal|infinite|both|forwards|backwards|alternate|reverse|running|paused)$/;

function transitionedProperties(d: Decl): string[] {
  if (d.prop === 'transition-property') return split(d.value, ',');
  if (d.prop !== 'transition') return [];
  return split(d.value, ',').flatMap((part) => {
    const name = split(part, ' ').find((t) => /^-?[a-z][a-z-]*$/.test(t) && !NOT_A_PROPERTY.test(t));
    return name ? [name] : [];
  });
}

/** Properties set inside every @keyframes block. */
function keyframeProperties(src: Source): Array<{ file: string; name: string; prop: string }> {
  const out: Array<{ file: string; name: string; prop: string }> = [];
  const re = /@keyframes\s+([\w-]+)\s*\{/g;
  for (const m of src.css.matchAll(re)) {
    let depth = 1;
    let i = m.index! + m[0].length;
    const start = i;
    while (i < src.css.length && depth > 0) {
      if (src.css[i] === '{') depth += 1;
      if (src.css[i] === '}') depth -= 1;
      i += 1;
    }
    const body = src.css.slice(start, i - 1);
    for (const p of body.matchAll(/([a-z-]+)\s*:/g)) out.push({ file: src.file, name: m[1]!, prop: p[1]! });
  }
  return out;
}

const allowed = (file: string, prop: string): boolean =>
  COMPOSITOR.has(prop) || PAINT.has(prop) || DISCRETE.has(prop) || `${file}|${prop}` in EXCEPTIONS;

describe('motion tokens: no raw durations, no layout animation', () => {
  const all = sources();
  const decls = all.flatMap(declarations);

  it('finds the transitions it guards (the scan itself works)', () => {
    expect(decls.length).toBeGreaterThan(40);
    expect(decls.some((d) => d.file === 'src/components/Navbar.ts')).toBe(true);
    expect(decls.some((d) => d.file === 'index.html')).toBe(true);
  });

  it('every transition and animation names a duration token, never a raw time', () => {
    const raw = decls.flatMap((d) => rawTimes(d.value).map((t) => `${d.file}: ${d.prop}: ${d.value} (${t})`));
    expect(raw).toEqual([]);
  });

  it('transitions move only transform and opacity, or a cheap paint; anything else is a listed exception', () => {
    const bad = decls.flatMap((d) => transitionedProperties(d).filter((p) => !allowed(d.file, p)).map((p) => `${d.file}: ${p} (${d.value})`));
    expect(bad).toEqual([]);
  });

  it('keyframes animate only transform and opacity', () => {
    const bad = all.flatMap(keyframeProperties).filter((k) => !COMPOSITOR.has(k.prop)).map((k) => `${k.file}: @keyframes ${k.name} sets ${k.prop}`);
    expect(bad).toEqual([]);
  });

  it('every exception is still in use and the design note explains it', () => {
    const used = new Set(decls.flatMap((d) => transitionedProperties(d).map((p) => `${d.file}|${p}`)));
    const note = readFileSync(join(FRONTEND, '..', 'docs/design/MOTION-SYSTEM.md'), 'utf8');
    for (const key of Object.keys(EXCEPTIONS)) {
      expect(used.has(key), `stale exception ${key}`).toBe(true);
      const [file, prop] = key.split('|');
      expect(note, key).toContain(file!.split('/').pop()!);
      expect(note, key).toContain(`\`${prop}\``);
    }
  });

  it('the checks catch what they are for (raw time, layout property, layout keyframe)', () => {
    const fake: Source = { file: 'x.css', css: '.a { transition: width 200ms ease; } .b { animation: grow var(--jp-dur) ease 0.3s; } @keyframes grow { from { height: 0; } }' };
    const d = declarations(fake);
    expect(d.flatMap((x) => rawTimes(x.value))).toEqual(['200ms', '0.3s']);
    expect(d.flatMap(transitionedProperties)).toEqual(['width']);
    expect(keyframeProperties(fake).map((k) => k.prop)).toEqual(['height']);
    expect(rawTimes('opacity var(--jp-dur-enter, 200ms) var(--jp-ease)')).toEqual([]);
    expect(rawTimes('0.01ms')).toEqual([]);
  });
});

describe('scripted smooth scrolling asks about reduced motion', () => {
  it("every behavior: 'smooth' in src is the no-preference side of a prefersReducedMotion() / reduced check", () => {
    // The CSS `scroll-behavior: auto !important` under reduce does not win over the behaviour a script passes.
    const bad = walk(join(FRONTEND, 'src'), /\.ts$/).flatMap((p) =>
      readFileSync(p, 'utf8').split('\n')
        .filter((line) => /behavior:\s*'smooth'/.test(line) && !/(prefersReducedMotion\(\)|reduced)\s*\?\s*'auto'\s*:\s*'smooth'/.test(line))
        .map((line) => `${relative(FRONTEND, p)}: ${line.trim()}`));
    expect(bad).toEqual([]);
  });
});

describe('motion tokens: the scale and the reduced-motion override', () => {
  const core = stripComments(read('src/styles/core.css'));
  const rootBlock = core.slice(core.indexOf(':root {'), core.indexOf('}', core.indexOf(':root {')));
  const tokens = Object.fromEntries([...rootBlock.matchAll(/(--jp-(?:dur|motion)-[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  const ms = (v: string): number => (v.endsWith('ms') ? Number(v.slice(0, -2)) : Number(v.slice(0, -1)) * 1000);

  it('feedback lasts 150 to 250 ms and a change of context 300 to 400 ms; the press is the one shorter exception', () => {
    expect(ms(tokens['--jp-dur-feedback']!)).toBeGreaterThanOrEqual(150);
    expect(ms(tokens['--jp-dur-enter']!)).toBeLessThanOrEqual(250);
    expect(ms(tokens['--jp-dur-enter']!)).toBeGreaterThanOrEqual(150);
    expect(ms(tokens['--jp-dur-feedback']!)).toBeLessThanOrEqual(250);
    expect(ms(tokens['--jp-dur-context']!)).toBeGreaterThanOrEqual(300);
    expect(ms(tokens['--jp-dur-context']!)).toBeLessThanOrEqual(400);
    expect(ms(tokens['--jp-dur-press']!)).toBeLessThan(150);
    // The older names follow the new ones, so a call site that still uses them moves with the scale.
    expect(tokens['--jp-dur-fast']).toBe('var(--jp-dur-feedback)');
  });

  it('prefers-reduced-motion sets every duration token near zero and every travel token to 0', () => {
    const start = core.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(start).toBeGreaterThan(-1);
    const block = core.slice(start, core.indexOf('*, *::before', start));
    const overrides = Object.fromEntries([...block.matchAll(/(--jp-(?:dur|motion)-[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
    const own = Object.entries(tokens).filter(([, v]) => !v.startsWith('var('));
    expect(own.length).toBeGreaterThanOrEqual(6);
    for (const [name] of own) {
      expect(overrides[name], `${name} has no reduced-motion value`).toBeDefined();
      if (name.startsWith('--jp-dur-')) expect(ms(overrides[name]!), name).toBeLessThanOrEqual(0.01);
      else expect(parseFloat(overrides[name]!), name).toBe(0);
    }
    // The blanket rule that catches anything without a token stays.
    expect(core.slice(start)).toMatch(/transition-duration:\s*0\.01ms !important/);
  });

  it('the design note names every token, the switch, how to measure on a phone and what is still to be seen', () => {
    const note = readFileSync(join(FRONTEND, '..', 'docs/design/MOTION-SYSTEM.md'), 'utf8');
    for (const name of Object.keys(tokens)) expect(note, name).toContain(`\`${name}\``);
    expect(note).toContain('VITE_FEATURE_MOTION_V2');
    expect(note).toMatch(/## Cómo medir INP y jank en un teléfono real/);
    expect(note).toMatch(/## Pendiente[\s\S]*390, 768, 1280 y 1920/);
  });
});
