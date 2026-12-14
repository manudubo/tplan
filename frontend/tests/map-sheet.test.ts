// @vitest-environment node
// WP-15: the build switch, the URL opt-in, the sheet's geometry and how the switch is wired.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isMapSheetEnabled, sheetLayoutRequested, SHEET_LAYOUT_KEY } from '@/modules/mapSheetFlag';
import { heightsFor, snapTo } from '@/pages/trip-edit/ui/mapSheet';

const root = resolve(__dirname, '../..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
    data,
  };
}

describe('the build switch VITE_FEATURE_MAP_SHEET', () => {
  it.each([
    [undefined, true], ['', true], ['true', true], ['1', true], ['anything', true],
    ['false', false], ['FALSE', false], ['0', false], ['off', false], ['no', false], [' off ', false],
  ])('%j -> %s', (flag, expected) => {
    expect(isMapSheetEnabled(flag)).toBe(expected);
  });

  it('is wired like the other switches: Dockerfile ARG and ENV, compose build arg, .env.example', () => {
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_FEATURE_MAP_SHEET=/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_MAP_SHEET=${VITE_FEATURE_MAP_SHEET}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_MAP_SHEET: ${FEATURE_MAP_SHEET:-true}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_MAP_SHEET=true$/m);
  });
});

describe('the URL opt-in', () => {
  it('is off without the parameter and without a stored choice', () => {
    expect(sheetLayoutRequested('', memory())).toBe(false);
    expect(sheetLayoutRequested('?tripId=1', memory())).toBe(false);
  });
  it('layout=sheet turns it on and keeps it for the session', () => {
    const store = memory();
    expect(sheetLayoutRequested('?tripId=1&layout=sheet', store)).toBe(true);
    expect(store.data.get(SHEET_LAYOUT_KEY)).toBe('sheet');
    expect(sheetLayoutRequested('?tripId=1', store)).toBe(true);
  });
  it('layout=tabs clears it', () => {
    const store = memory({ [SHEET_LAYOUT_KEY]: 'sheet' });
    expect(sheetLayoutRequested('?layout=tabs', store)).toBe(false);
    expect(store.data.has(SHEET_LAYOUT_KEY)).toBe(false);
    expect(sheetLayoutRequested('?tripId=1', store)).toBe(false);
  });
  it('an unknown value changes nothing', () => {
    expect(sheetLayoutRequested('?layout=weird', memory({ [SHEET_LAYOUT_KEY]: 'sheet' }))).toBe(true);
    expect(sheetLayoutRequested('?layout=weird', memory())).toBe(false);
  });
  it('blocked storage still honours the parameter of this visit', () => {
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
    expect(sheetLayoutRequested('?layout=sheet', blocked)).toBe(true);
    expect(sheetLayoutRequested('', blocked)).toBe(false);
    expect(sheetLayoutRequested('?layout=sheet', null)).toBe(true);
  });
});

describe('the sheet heights', () => {
  it('closed is the handle row, half is about half the stage, full leaves the strip for the zoom buttons', () => {
    expect(heightsFor(600, 57, 104)).toEqual({ closed: 57, half: 300, full: 496 });
  });
  it('half never drops below a handle row plus a usable slice, and never passes full', () => {
    expect(heightsFor(200, 57, 104).half).toBe(96);
    const tiny = heightsFor(150, 57, 104);
    expect(tiny.half).toBeLessThanOrEqual(tiny.full);
    expect(tiny.full).toBeGreaterThan(tiny.closed);
  });
});

describe('where a released drag lands', () => {
  const heights = { closed: 57, half: 300, full: 500 };
  it('the nearest position when the finger was slow', () => {
    expect(snapTo(120, 0, 'half', heights)).toBe('closed');
    expect(snapTo(260, 0.1, 'closed', heights)).toBe('half');
    expect(snapTo(470, -0.2, 'half', heights)).toBe('full');
    expect(snapTo(310, 0, 'half', heights)).toBe('half');
  });
  it('a fling goes at least one position its way', () => {
    expect(snapTo(320, -1, 'half', heights)).toBe('full');
    expect(snapTo(290, 1, 'half', heights)).toBe('closed');
    expect(snapTo(60, -1, 'closed', heights)).toBe('half');
  });
  it('a long drag past a fling still lands where it ended', () => {
    expect(snapTo(60, 1, 'full', heights)).toBe('closed');
    expect(snapTo(500, -1, 'closed', heights)).toBe('full');
  });
  it('a fling at an end stays there', () => {
    expect(snapTo(500, -1, 'full', heights)).toBe('full');
    expect(snapTo(57, 1, 'closed', heights)).toBe('closed');
  });
});
