// @vitest-environment jsdom
// Production measurement (Dec 17 2026, task b of docs/design/ux-ronda-4/tareas-nucleo.md): pressing the keyboard's Go/Enter
// with the rows already on screen searched again and added nothing, so every place cost an extra tap on a row.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PlaceSearch, DEFAULT_DEBOUNCE_MS } from '@/pages/trip-edit/placeSearch';
import { createPlaceBox } from '@/pages/trip-edit/ui/placeBox';
import type { Place } from '@/pages/trip-edit/model';

const hit = (label: string, lat = '35.0394', lon = '135.7292') => ({ lat, lon, display_name: label });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

function mount(search: PlaceSearch, extra: { onFreeText?: (t: string) => void } = {}) {
  const picked: Place[] = [];
  const box = createPlaceBox({ label: 'Agregar', placeholder: '', search, onPlace: (p) => picked.push(p), ...extra });
  document.body.appendChild(box.el);
  const type = async (text: string) => {
    box.input.value = text;
    box.input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_MS + 10);
  };
  const key = (k: string) => box.input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  return { box, picked, type, key };
}

describe('place box: Enter takes the top row', () => {
  it('adds the first place when the rows answer what is typed', async () => {
    const search = vi.fn(async () => [hit('Kinkaku-ji, Kyoto, Japan'), hit('Kinkaku Hotel, Kyoto, Japan', '35.1', '135.8')]);
    const { picked, type, key, box } = mount(new PlaceSearch({ search, mode: 'proxy' }));
    await type('Kinkaku');
    key('Enter');
    expect(picked.map((p) => p.name)).toEqual(['Kinkaku-ji']);
    expect(box.input.value).toBe('');
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('takes the highlighted row over the top one', async () => {
    const search = vi.fn(async () => [hit('Kinkaku-ji, Kyoto, Japan'), hit('Kinkaku Hotel, Kyoto, Japan', '35.1', '135.8')]);
    const { picked, type, key } = mount(new PlaceSearch({ search, mode: 'proxy' }));
    await type('Kinkaku');
    key('ArrowDown');
    key('ArrowDown');
    key('Enter');
    expect(picked.map((p) => p.name)).toEqual(['Kinkaku Hotel']);
  });

  it('searches instead when the rows on screen answer an earlier, shorter text', async () => {
    let answer = [hit('Kinkaku-ji, Kyoto, Japan')];
    const search = vi.fn(async () => answer);
    const { picked, type, key, box } = mount(new PlaceSearch({ search, mode: 'proxy' }));
    await type('Kinkaku');
    answer = [hit('Kinkakuji Station, Kyoto, Japan', '35.2', '135.7')];
    box.input.value = 'Kinkakuji st';
    box.input.dispatchEvent(new Event('input')); // still waiting out the pause: the old rows stay on screen
    key('Enter');
    expect(picked).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('never takes the free-text row on Enter alone', async () => {
    const free: string[] = [];
    const search = vi.fn(async () => []);
    const { picked, type, key } = mount(new PlaceSearch({ search, mode: 'proxy' }), { onFreeText: (t) => free.push(t) });
    await type('Casa de Aiko');
    key('Enter');
    expect(picked).toEqual([]);
    expect(free).toEqual([]);
  });
});

describe('place box: what each row is', () => {
  it('names a station next to the shrine of the same name', async () => {
    const search = vi.fn(async () => [
      { lat: '34.9671', lon: '135.7727', display_name: 'Fushimi Inari Taisha, Kyoto, Japan', category: 'amenity', type: 'place_of_worship' },
      { lat: '34.9677', lon: '135.7705', display_name: 'Fushimi-Inari, Kyoto, Japan', category: 'railway', type: 'station' },
      { lat: '34.9', lon: '135.7', display_name: 'Inari, Kyoto, Japan', category: 'weird', type: 'thing' },
    ]);
    const { type, box } = mount(new PlaceSearch({ search, mode: 'proxy' }));
    await type('Fushimi Inari');
    const rows = [...box.el.querySelectorAll('.place-option small')].map((n) => n.textContent);
    expect(rows[0]).toMatch(/^Temple or shrine · /);
    expect(rows[1]).toMatch(/^Station · /);
    expect(rows[2]).not.toMatch(/·.*·/);
  });
});
