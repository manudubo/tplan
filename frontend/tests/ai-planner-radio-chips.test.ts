// @vitest-environment jsdom
// UX-17 / P-2 (docs/design/ux-ronda-4/heuristica-wcag22.md): a single-choice chip (a radio) is not drawn with the check mark of
// a multiple choice. Radios get a filled square; checkboxes keep the tick.
import { describe, it, expect } from 'vitest';
import { chipGroup } from '../src/pages/aiPlannerCards';

const TICK = 'M5 12.5l4.5 4.5L19 7.5';

describe('chip marks (UX-17)', () => {
  it('radio chips draw the single-choice mark, not the tick', () => {
    const g = chipGroup({ name: 'days', multi: false, options: ['3', '5'], selected: ['5'], labelledBy: 'x' });
    const chips = [...g.querySelectorAll('.ai-chip')];
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      expect(chip.querySelector('input')!.type).toBe('radio');
      expect(chip.querySelector('svg.ai-radio-icon'), 'radio mark').not.toBeNull();
      expect(chip.querySelector(`path[d="${TICK}"]`), 'no tick').toBeNull();
    }
  });
  it('checkbox chips keep the tick', () => {
    const g = chipGroup({ name: 'tastes', multi: true, options: ['Food', 'Art'], selected: [], labelledBy: 'x' });
    for (const chip of g.querySelectorAll('.ai-chip')) {
      expect(chip.querySelector('input')!.type).toBe('checkbox');
      expect(chip.querySelector(`path[d="${TICK}"]`)).not.toBeNull();
      expect(chip.querySelector('.ai-radio-icon')).toBeNull();
    }
  });
});
