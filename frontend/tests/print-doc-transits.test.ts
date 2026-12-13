// V5 print gap: the legs between the stops are on the paper, in the city they arrive in, with the booking reference.
import { describe, it, expect, beforeEach } from 'vitest';
import { buildPrintContent, type PrintTrip, type PrintTransit } from '@/modules/printDoc';
import { setLocale } from '@/i18n/locale';

const leg = (over: Partial<PrintTransit>): PrintTransit => ({
  id: '1', from_destination_id: 'a', to_destination_id: 'b', mode: 'train', carrier: 'JR', number: '503',
  from_place: null, to_place: null, depart_at: '2026-03-01T09:30', arrive_at: '2026-03-01T11:45',
  reference_code: null, notes: null, order_index: 0, ...over,
});
const trip = (transits: PrintTransit[]): PrintTrip => ({
  name: 'Trip', description: null, start_date: '2026-03-01', end_date: '2026-03-05', is_public: false, public_slug: null,
  destinations: [
    { id: 'a', city_name: 'Tokyo', start_date: '2026-03-01', end_date: '2026-03-01', order_index: 0, days: [] },
    { id: 'b', city_name: 'Kyoto', start_date: '2026-03-01', end_date: '2026-03-05', order_index: 1, days: [] },
  ],
  transits,
});
const render = (t: PrintTrip): HTMLElement => {
  const host = document.createElement('div');
  host.appendChild(buildPrintContent(t, 'https://x.test/'));
  return host;
};

describe('printed transit legs', () => {
  beforeEach(() => setLocale('en'));

  it('prints a leg once, in the city it arrives in, with name, times, route and booking reference', () => {
    const host = render(trip([leg({ reference_code: 'ABC123', notes: 'Seat 12A' })]));
    const cities = [...host.querySelectorAll('.pd-city')];
    expect(cities[0]!.querySelector('.pd-legs')).toBeNull();
    const block = cities[1]!.querySelector('.pd-legs')!;
    expect(block.querySelector('.pd-legs-title')!.textContent).toBe('Getting here');
    const text = block.textContent!;
    expect(text).toContain('Train JR 503');
    expect(text).toContain('09:30');
    expect(text).toContain('11:45');
    expect(text).toContain('Tokyo to Kyoto');
    expect(text).toContain('Booking reference: ABC123');
    expect(text).toContain('Seat 12A');
    expect(host.querySelectorAll('.pd-leg')).toHaveLength(1);
  });

  it('prefers the place typed on the leg over the city name', () => {
    const host = render(trip([leg({ from_place: 'Tokyo Station', to_place: 'Kyoto Station' })]));
    expect(host.querySelector('.pd-leg')!.textContent).toContain('Tokyo Station to Kyoto Station');
  });

  it('keeps legs in route order and never prints the price', () => {
    const host = render(trip([
      leg({ id: '2', order_index: 1, mode: 'bus', carrier: null, number: null }),
      { ...leg({ id: '1', order_index: 0 }), price_minor: 12345, price_currency: 'JPY' } as PrintTransit,
    ]));
    const names = [...host.querySelectorAll('.pd-leg .pd-name')].map((n) => n.textContent);
    expect(names).toEqual(['Train JR 503', 'Bus']);
    expect(host.textContent).not.toContain('12345');
  });

  it('a leg whose arrival city is gone is not lost: it goes under "Other transport"', () => {
    const host = render(trip([leg({ to_destination_id: 'gone' })]));
    expect(host.textContent).toContain('Other transport');
    expect(host.querySelectorAll('.pd-leg')).toHaveLength(1);
  });

  it('a trip without legs prints exactly as before', () => {
    const host = render(trip([]));
    expect(host.querySelector('.pd-legs')).toBeNull();
    expect(host.textContent).not.toContain('Other transport');
  });

  it('speaks Spanish', () => {
    setLocale('es');
    const host = render(trip([leg({ reference_code: 'ABC123' })]));
    expect(host.textContent).toContain('Cómo llegar');
    expect(host.textContent).toContain('Código de reserva: ABC123');
    expect(host.textContent).toContain('Tokyo a Kyoto');
  });
});
