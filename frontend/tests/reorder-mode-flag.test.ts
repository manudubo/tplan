// @vitest-environment node
// WP-14: the build switch VITE_FEATURE_REORDER_MODE and how it is wired.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isReorderModeEnabled } from '@/modules/reorderModeFlag';

const root = resolve(__dirname, '../..');
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8');

describe('the build switch VITE_FEATURE_REORDER_MODE', () => {
  it.each([
    [undefined, true], ['', true], ['true', true], ['1', true], ['anything', true],
    ['false', false], ['FALSE', false], ['0', false], ['off', false], ['no', false], [' off ', false],
  ])('%j -> %s', (flag, expected) => {
    expect(isReorderModeEnabled(flag)).toBe(expected);
  });

  it('is wired like the other switches: Dockerfile ARG and ENV, compose build arg, .env.example', () => {
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_FEATURE_REORDER_MODE=/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_REORDER_MODE=${VITE_FEATURE_REORDER_MODE}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_REORDER_MODE: ${FEATURE_REORDER_MODE:-true}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_REORDER_MODE=true$/m);
  });
});
