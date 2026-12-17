// @vitest-environment jsdom
// WCAG 3.3.7 Redundant Entry (N-01 / P-3 of docs/design/ux-ronda-4/heuristica-wcag22.md): "Draft it with AI" in the create-trip
// sheet hands the place and the dates already typed there to the planner, which shows them instead of asking again.
import { describe, it, expect, afterEach } from 'vitest';
import { openAiPlanner, resetAiPlanner } from '../src/pages/aiPlanner';
import { createFormPrefill } from '../src/pages/dashboard';

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

afterEach(() => {
  resetAiPlanner();
  document.body.innerHTML = '';
});

describe('planner prefill from the create-trip sheet', () => {
  it('reads the place from the "Where to?" step, else the name, and both dates', () => {
    document.body.innerHTML = `
      <div id="trip-dest-group"><input id="trip-dest" value="Kyoto, Japan"></div>
      <input id="trip-name" value="Kyoto"><input id="trip-start" value="2026-04-01"><input id="trip-end" value="2026-04-05">`;
    expect(createFormPrefill()).toEqual({ place: 'Kyoto, Japan', start: '2026-04-01', end: '2026-04-05' });
    byId('trip-dest-group').hidden = true;
    expect(createFormPrefill().place).toBe('Kyoto');
    byId<HTMLInputElement>('trip-start').value = '';
    byId<HTMLInputElement>('trip-end').value = '';
    expect(createFormPrefill()).toEqual({ place: 'Kyoto' });
  });

  it('the planner opens with the place in the request, the first day and the number of days', () => {
    openAiPlanner({ place: 'Kyoto, Japan', start: '2026-04-01', end: '2026-04-05' });
    expect(byId<HTMLTextAreaElement>('ai-prompt').value).toBe('Kyoto, Japan');
    expect(byId<HTMLInputElement>('ai-start').value).toBe('2026-04-01');
    expect(byId<HTMLInputElement>('ai-days').value).toBe('5');
    const checked = [...document.querySelectorAll<HTMLInputElement>('input[name="ai-days-chip"]')].filter((i) => i.checked);
    expect(checked.map((i) => parseInt(i.value, 10))).toEqual([5]);
  });

  it('without a prefill the form is as before', () => {
    openAiPlanner();
    expect(byId<HTMLTextAreaElement>('ai-prompt').value).toBe('');
    expect(byId<HTMLInputElement>('ai-days').value).toBe('5');
  });

  it('a malformed date is ignored, not put in the field', () => {
    openAiPlanner({ place: 'Lisbon', start: 'tomorrow', end: '2026-04-05' });
    expect(byId<HTMLTextAreaElement>('ai-prompt').value).toBe('Lisbon');
    expect(byId<HTMLInputElement>('ai-start').value).not.toBe('tomorrow');
  });
});

describe('the "Draft it with AI" button passes the prefill', () => {
  it('reads the sheet before closing it and hands the values to openAiPlanner', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '../src/pages/dashboard.ts'), 'utf8');
    const handler = src.slice(src.indexOf("getElementById('plan-with-ai-btn')"), src.indexOf("getElementById('plan-with-ai-btn')") + 500);
    expect(handler.indexOf('createFormPrefill()')).toBeGreaterThan(-1);
    expect(handler.indexOf('createFormPrefill()')).toBeLessThan(handler.indexOf('closeCreateForm()'));
    expect(handler).toContain('openAiPlanner(prefill)');
  });
});
