// Roadmap v5 print gap (docs/design/ux-redesign-v4/V4-08-print.md): a place's street address (0044) is printed under its
// name, before the notes, in the body text; a place without one prints as before.
import { describe, it, expect, beforeEach } from 'vitest';
import { buildPrintContent, type PrintTrip, type PrintActivity } from '@/modules/printDoc';
import { setLocale } from '@/i18n/locale';

const act = (over: Partial<PrintActivity>): PrintActivity => ({
  name: 'Place', notes: null, time: null, is_optional: false, maps_url: null, order_index: 0, ...over,
});
const trip = (activities: PrintActivity[]): PrintTrip => ({
  name: 'Lisbon', description: null, start_date: '2027-05-01', end_date: '2027-05-01', is_public: false, public_slug: null,
  destinations: [{ id: 'a', city_name: 'Lisbon', start_date: '2027-05-01', end_date: '2027-05-01', order_index: 0,
    days: [{ date: '2027-05-01', label: null, order_index: 0, activities }] }],
  transits: [],
});
const rows = (t: PrintTrip): HTMLElement[] => {
  const host = document.createElement('div');
  host.appendChild(buildPrintContent(t, 'https://x.test/'));
  return [...host.querySelectorAll<HTMLElement>('.pd-row:not(.pd-empty)')];
};

describe('printed address of a place', () => {
  beforeEach(() => setLocale('en'));

  it('prints the address right under the name, before the notes', () => {
    const [row] = rows(trip([act({ name: 'Time Out Market', address: '  Av. 24 de Julho 49, Lisbon  ', notes: 'Lunch' })]));
    const lines = [...row!.querySelectorAll('.pd-what > p')].map((p) => [p.className, p.textContent]);
    expect(lines.slice(0, 3)).toEqual([
      ['pd-line', 'Time Out Market'],
      ['pd-address', 'Av. 24 de Julho 49, Lisbon'],
      ['pd-note', 'Lunch'],
    ]);
  });

  it('a place without an address, or with only spaces, prints exactly as before', () => {
    for (const address of [undefined, null, '', '   ']) {
      const [row] = rows(trip([act({ name: 'Belem', address, notes: 'Pastries' })]));
      expect(row!.querySelector('.pd-address')).toBeNull();
      expect([...row!.querySelectorAll('.pd-what > p')].map((p) => p.className)).toEqual(['pd-line', 'pd-note']);
    }
  });

  it('the address is text, never markup', () => {
    const [row] = rows(trip([act({ address: '<img src=x onerror=alert(1)> Rua 1' })]));
    expect(row!.querySelector('.pd-address img')).toBeNull();
    expect(row!.querySelector('.pd-address')!.textContent).toBe('<img src=x onerror=alert(1)> Rua 1');
  });
});
