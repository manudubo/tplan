// @vitest-environment node
// V4-07: the offline travel estimate (modules/intel/travel.ts) and the Today card's clock arithmetic (modules/intel/clock.ts).
import { describe, expect, it } from 'vitest';
import { TRAVEL, distanceKm, estimateTravel, formatKm, splitMinutes, toPoint } from '@/modules/intel/travel';
import { formatRelativeMinutes, minutesUntil, parseHHMM, wallMinutes } from '@/modules/intel/clock';

// Kyoto Station and Kiyomizu-dera are about 2.6 km apart in a straight line; Fushimi Inari is about 5 km from the station.
const KYOTO_STATION = { lat: 34.9858, lng: 135.7588 };
const KIYOMIZU = { lat: 34.9949, lng: 135.785 };
const NISHIKI = { lat: 35.005, lng: 135.7648 };
const NEAR_NISHIKI = { lat: 35.0052, lng: 135.7655 };
const HIMEJI = { lat: 34.8394, lng: 134.6939 };

describe('toPoint', () => {
  it('accepts a finite point and rejects the missing ones', () => {
    expect(toPoint({ lat: 1, lng: 2 })).toEqual({ lat: 1, lng: 2 });
    expect(toPoint(null)).toBeNull();
    expect(toPoint(undefined)).toBeNull();
    expect(toPoint({ lat: 1 })).toBeNull();
    expect(toPoint({ lat: NaN, lng: 2 })).toBeNull();
    expect(toPoint({ lat: 91, lng: 2 })).toBeNull();
    expect(toPoint({ lat: 1, lng: 181 })).toBeNull();
  });
  it('reads (0, 0) as "no location", not as a place in the ocean', () => {
    expect(toPoint({ lat: 0, lng: 0 })).toBeNull();
    expect(toPoint({ lat: 0, lng: 1 })).not.toBeNull();
  });
});

describe('distanceKm', () => {
  it('is the great-circle distance, symmetric', () => {
    const d = distanceKm(KYOTO_STATION, KIYOMIZU)!;
    expect(d).toBeGreaterThan(2.2);
    expect(d).toBeLessThan(3);
    expect(distanceKm(KIYOMIZU, KYOTO_STATION)).toBeCloseTo(d, 9);
  });
  it('is null when either place has no coordinates', () => {
    expect(distanceKm(KYOTO_STATION, null)).toBeNull();
    expect(distanceKm({ lat: 1 }, KIYOMIZU)).toBeNull();
  });
  it('is 0 for the same point', () => {
    expect(distanceKm(NISHIKI, NISHIKI)).toBe(0);
  });
});

describe('estimateTravel', () => {
  it('walks when the stretched path is within the walk limit', () => {
    const e = estimateTravel(NISHIKI, NEAR_NISHIKI)!;
    expect(e.mode).toBe('walk');
    expect(e.km).toBeLessThan(0.2);
    expect(e.minutes).toBeGreaterThanOrEqual(1);
  });
  it('never says 0 minutes for equal points', () => {
    expect(estimateTravel(NISHIKI, NISHIKI)).toEqual({ km: 0, minutes: 1, mode: 'walk' });
  });
  it('uses transit beyond the walk limit, with the 1.3 detour on the path', () => {
    const e = estimateTravel(KYOTO_STATION, KIYOMIZU)!;
    expect(e.mode).toBe('transit');
    const path = e.km * TRAVEL.DETOUR;
    expect(e.minutes).toBe(Math.round(TRAVEL.CITY_OVERHEAD_MIN + (path / TRAVEL.CITY_KMH) * 60));
  });
  it('has no jump at the walk limit: just over it the transit estimate is within a minute of the walk', () => {
    const walkMin = (TRAVEL.WALK_MAX_KM / TRAVEL.WALK_KMH) * 60;
    expect(walkMin).toBeCloseTo(20, 5);
    const justOver = estimateTravel({ lat: 35, lng: 135 }, { lat: 35 + (1.51 / TRAVEL.DETOUR) / 111.2, lng: 135 })!;
    expect(justOver.mode).toBe('transit');
    expect(Math.abs(justOver.minutes - walkMin)).toBeLessThanOrEqual(1);
  });
  it('is 45 minutes door to door at the end of the city leg and slower per km after it', () => {
    const km = TRAVEL.CITY_LEG_KM / TRAVEL.DETOUR;
    expect(estimateTravel({ lat: 35, lng: 135 }, { lat: 35 + km / 111.2, lng: 135 })!.minutes).toBeCloseTo(45, 0);
  });
  it('treats a day trip at rail speed (Kyoto to Himeji is about 2 h, not 6 h)', () => {
    const e = estimateTravel(KYOTO_STATION, HIMEJI)!;
    expect(e.km).toBeGreaterThan(90);
    expect(e.minutes).toBeGreaterThan(90);
    expect(e.minutes).toBeLessThan(180);
  });
  it('is monotonic in the distance', () => {
    let last = 0;
    for (const km of [0.1, 0.5, 1, 1.2, 2, 5, 10, 30, 80, 150]) {
      const m = estimateTravel({ lat: 35, lng: 135 }, { lat: 35 + km / 111.2, lng: 135 })!.minutes;
      expect(m).toBeGreaterThanOrEqual(last);
      last = m;
    }
  });
  it('is null without coordinates on either side', () => {
    expect(estimateTravel(null, NISHIKI)).toBeNull();
    expect(estimateTravel(NISHIKI, { lat: undefined, lng: undefined })).toBeNull();
  });
});

describe('formatKm and splitMinutes', () => {
  it('uses metres under a kilometre, one decimal under ten, none beyond', () => {
    expect(formatKm(0.004, 'en')).toBe('10 m');
    expect(formatKm(0.85, 'en')).toBe('850 m');
    expect(formatKm(1.234, 'en')).toBe('1.2 km');
    expect(formatKm(14.6, 'en')).toBe('15 km');
  });
  it('follows the locale decimal separator', () => {
    expect(formatKm(1.234, 'es')).toMatch(/^1,2\s?km$/);
  });
  it('splits minutes into hours and minutes and never goes negative', () => {
    expect(splitMinutes(80)).toEqual({ h: 1, m: 20 });
    expect(splitMinutes(45)).toEqual({ h: 0, m: 45 });
    expect(splitMinutes(-5)).toEqual({ h: 0, m: 0 });
  });
});

describe('parseHHMM', () => {
  it('reads valid times and refuses the rest', () => {
    expect(parseHHMM('09:30')).toBe(570);
    expect(parseHHMM('9:05')).toBe(545);
    expect(parseHHMM('00:00')).toBe(0);
    expect(parseHHMM('23:59')).toBe(1439);
    expect(parseHHMM('24:00')).toBeNull();
    expect(parseHHMM('12:60')).toBeNull();
    expect(parseHHMM('noon')).toBeNull();
    expect(parseHHMM('')).toBeNull();
    expect(parseHHMM(null)).toBeNull();
    expect(parseHHMM(undefined)).toBeNull();
  });
});

describe('wallMinutes and minutesUntil', () => {
  // 2026-03-01 01:00 UTC is 10:00 in Tokyo.
  const instant = new Date(Date.UTC(2026, 2, 1, 1, 0, 0));
  it('reads the clock of the zone, not the viewer’s', () => {
    expect(wallMinutes(instant, 'Asia/Tokyo')).toBe(600);
    expect(wallMinutes(instant, 'UTC')).toBe(60);
  });
  it('treats midnight in a zone as 0 (h23, never 24)', () => {
    expect(wallMinutes(new Date(Date.UTC(2026, 2, 1, 15, 5, 0)), 'Asia/Tokyo')).toBe(5);
  });
  it('falls back to the local clock for no zone or a bad zone', () => {
    const local = instant.getHours() * 60 + instant.getMinutes();
    expect(wallMinutes(instant, null)).toBe(local);
    expect(wallMinutes(instant, 'Not/AZone')).toBe(local);
  });
  it('counts minutes to a later time and to an earlier one', () => {
    expect(minutesUntil('10:25', instant, 'Asia/Tokyo')).toBe(25);
    expect(minutesUntil('09:55', instant, 'Asia/Tokyo')).toBe(-5);
    expect(minutesUntil('10:00', instant, 'Asia/Tokyo')).toBe(0);
    expect(minutesUntil('bad', instant, 'Asia/Tokyo')).toBeNull();
  });
});

describe('formatRelativeMinutes', () => {
  it('uses minutes under an hour and hours beyond, in the locale', () => {
    expect(formatRelativeMinutes(25, 'en')).toBe('in 25 minutes');
    expect(formatRelativeMinutes(-5, 'en')).toBe('5 minutes ago');
    expect(formatRelativeMinutes(0, 'en')).toBe('this minute');
    expect(formatRelativeMinutes(120, 'en')).toBe('in 2 hours');
    expect(formatRelativeMinutes(25, 'es')).toBe('dentro de 25 minutos');
    expect(formatRelativeMinutes(-5, 'es')).toBe('hace 5 minutos');
  });
  it('rounds 90 minutes to hours rather than saying 90 minutes', () => {
    expect(formatRelativeMinutes(59, 'en')).toBe('in 59 minutes');
    expect(formatRelativeMinutes(90, 'en')).toMatch(/hour/);
  });
});
