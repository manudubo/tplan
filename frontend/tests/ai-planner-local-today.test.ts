// @vitest-environment jsdom
// FP-16 / P-1 (docs/design/ux-ronda-4/heuristica-wcag22.md): the planner's "today" (the earliest first day) is the person's
// local calendar day, not the UTC one. In Buenos Aires after 21:00 the UTC day is already tomorrow, so today could not be picked.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';

const originalTz = process.env['TZ'];
beforeAll(() => { process.env['TZ'] = 'America/Argentina/Buenos_Aires'; });
afterAll(() => { if (originalTz === undefined) delete process.env['TZ']; else process.env['TZ'] = originalTz; });
afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ''; });

describe('planner: local today (FP-16)', () => {
  it('at 22:30 in UTC-3 the earliest first day is still today', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T01:30:00Z')); // 22:30 of the 17th in Buenos Aires
    expect(new Date().getDate()).toBe(17); // the zone took effect
    const { openAiPlanner, resetAiPlanner } = await import('../src/pages/aiPlanner');
    openAiPlanner();
    expect((document.getElementById('ai-start') as HTMLInputElement).min).toBe('2026-12-17');
    resetAiPlanner();
  });
});
