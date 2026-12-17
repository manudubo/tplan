// N-04 (docs/design/ux-ronda-4/heuristica-wcag22.md): in the create-trip sheet a length alone ("5 days") starts the trip today,
// and the start shortcuts were folded under "Pick dates" (three taps). They are on view now, one tap, right under the lengths.
import { describe, it, expect } from 'vitest';
import { dateShortcuts } from '@/modules/dateShortcuts';

function compact() {
  document.body.innerHTML = '<input id="s" type="date"><input id="e" type="date"><div id="trip-date-fields" hidden></div>';
  const start = document.getElementById('s') as HTMLInputElement;
  const end = document.getElementById('e') as HTMLInputElement;
  const panel = document.getElementById('trip-date-fields') as HTMLElement;
  const root = dateShortcuts({ start, end, panel, now: () => new Date(2026, 11, 8) });
  document.body.append(root);
  return { root, start, end };
}

describe('create-trip dates: the start shortcuts are not folded (N-04)', () => {
  it('Today, Next Monday and Next month are outside the folded part, after the lengths', () => {
    const { root } = compact();
    const starts = root.querySelector<HTMLElement>('.qd-starts')!;
    expect(starts).not.toBeNull();
    expect(starts.closest('.qd-more')).toBeNull();
    expect([...starts.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Today', 'Next Monday', 'Next month']);
    const kids = [...root.children];
    expect(kids.indexOf(starts)).toBe(kids.indexOf(root.querySelector('.qd-lengths')!) + 1);
  });
  it('a start and a length in two taps, without opening "Pick dates"', () => {
    const { root, start, end } = compact();
    const tap = (label: string): void => [...root.querySelectorAll('button')].find((b) => b.textContent === label)!.click();
    tap('Next Monday');
    tap('5 days');
    expect(start.value).toBe('2026-12-14');
    expect(end.value).toBe('2026-12-18');
    expect(root.querySelector<HTMLElement>('.qd-more')!.hidden).toBe(true);
  });
});
