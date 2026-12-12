// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest';
import { buildTripIcs, countIcsEvents, escapeIcsText, foldIcsLine, icsFileName } from '@/modules/icsExport';
import type { ApiActivity, ApiDestination, ApiTrip } from '@/types';

const NOW = new Date(Date.UTC(2026, 0, 5, 8, 9, 10));

function activity(over: Partial<ApiActivity> = {}): ApiActivity {
  return {
    id: 'a1',
    name: 'Senso-ji',
    lat: 35.7148,
    lng: 139.7967,
    notes: null,
    is_optional: false,
    is_generic: false,
    maps_url: null,
    order_index: 0,
    time: null,
    ...over,
  };
}

function dest(over: Partial<ApiDestination> = {}): ApiDestination {
  return {
    id: 'd1',
    trip_id: 't1',
    city_name: 'Tokyo',
    country: 'Japan',
    start_date: '2026-02-22',
    end_date: '2026-02-25',
    lat: 35.68,
    lng: 139.76,
    zoom_level: 12,
    order_index: 0,
    days: [{ id: 'day1', date: '2026-02-22', label: null, color_hex: null, order_index: 0, activities: [activity()] }],
    ...over,
  };
}

function trip(destinations: ApiDestination[] = [dest()], name = 'Japan 2026'): ApiTrip {
  return {
    id: 't1', user_id: 'u1', name, description: null, start_date: null, end_date: null,
    cover_image_url: null, is_public: false, public_slug: null, destinations,
  };
}

const ORIGINAL_TZ = process.env.TZ;
afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

describe('escapeIcsText', () => {
  it('escapes backslash, semicolon, comma and newlines', () => {
    expect(escapeIcsText('a\\b;c,d\ne\r\nf')).toBe('a\\\\b\\;c\\,d\\ne\\nf');
  });
  it('drops control characters that cannot appear in a content line', () => {
    expect(escapeIcsText('a\u0000b\u0007c')).toBe('abc');
  });
});

describe('foldIcsLine', () => {
  it('leaves a short line alone', () => {
    expect(foldIcsLine('SUMMARY:Hi')).toBe('SUMMARY:Hi');
  });
  it('folds at 75 octets with CRLF + space and round-trips', () => {
    const line = 'DESCRIPTION:' + 'x'.repeat(200);
    const folded = foldIcsLine(line);
    const parts = folded.split('\r\n');
    expect(parts[0]!.length).toBe(75);
    for (const p of parts.slice(1)) {
      expect(p.startsWith(' ')).toBe(true);
      expect(p.length).toBeLessThanOrEqual(75);
    }
    expect(parts.map((p, i) => (i === 0 ? p : p.slice(1))).join('')).toBe(line);
  });
  it('counts octets not characters and never splits a multibyte character', () => {
    const line = 'SUMMARY:' + '東京'.repeat(40);
    const parts = foldIcsLine(line).split('\r\n');
    const enc = new TextEncoder();
    for (const p of parts) expect(enc.encode(p).length).toBeLessThanOrEqual(75);
    const joined = parts.map((p, i) => (i === 0 ? p : p.slice(1))).join('');
    expect(joined).toBe(line);
    expect(joined).not.toContain('�');
  });
});

describe('buildTripIcs', () => {
  it('is a CRLF document with calendar header, name and end', () => {
    const ics = buildTripIcs(trip(), NOW);
    expect(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('X-WR-CALNAME:Japan 2026\r\n');
    expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
  });

  it('is a PUBLISH calendar that asks to be refreshed hourly (feed and file are the same document)', () => {
    const ics = buildTripIcs(trip(), NOW);
    expect(ics).toContain('METHOD:PUBLISH\r\n');
    expect(ics).toContain('REFRESH-INTERVAL;VALUE=DURATION:PT1H\r\n');
    expect(ics).toContain('X-PUBLISHED-TTL:PT1H\r\n');
  });

  it('writes a transit leg as a timed event and never its booking reference', () => {
    const t: ApiTrip = {
      ...trip([dest({ id: 'd1', city_name: 'Tokyo' }), dest({ id: 'd2', city_name: 'Kyoto', start_date: '2026-02-25', end_date: '2026-02-27', days: [] })]),
      transits: [
        {
          id: 'l1', trip_id: 't1', from_destination_id: 'd1', to_destination_id: 'd2', mode: 'train', carrier: 'JR', number: 'Nozomi 225',
          from_place: null, to_place: null, depart_at: '2026-02-25 10:03:00', arrive_at: '2026-02-25 12:15:00',
          reference_code: 'PNR-SECRET', notes: null, order_index: 0,
        },
      ],
    };
    const ics = buildTripIcs(t, NOW);
    expect(ics).toContain('UID:transit-l1@travelmap.invalid');
    expect(ics).toContain('DTSTART:20260225T100300\r\nDTEND:20260225T121500\r\nSUMMARY:Train: Tokyo to Kyoto\r\nDESCRIPTION:JR Nozomi 225');
    expect(ics).not.toContain('PNR-SECRET');
    expect(countIcsEvents(t)).toBe(countIcsEvents({ ...t, transits: [] }) + 1);
  });

  it('gives every event a UID and a DTSTAMP in UTC', () => {
    const ics = buildTripIcs(trip(), NOW);
    expect(ics.match(/DTSTAMP:20260105T080910Z/g)).toHaveLength(2); // stay + activity
    expect(ics).toContain('UID:activity-a1@travelmap.invalid');
    expect(ics).toContain('UID:stay-d1@travelmap.invalid');
  });

  it('keeps UIDs stable across exports', () => {
    const uids = (s: string) => s.match(/^UID:.*$/gm);
    expect(uids(buildTripIcs(trip(), NOW))).toEqual(uids(buildTripIcs(trip(), new Date(0))));
  });

  it('writes a timed activity as floating local time, one hour long', () => {
    const t = trip([dest({ days: [{ id: 'x', date: '2026-02-22', label: null, color_hex: null, order_index: 0, activities: [activity({ time: '09:30' })] }] })]);
    const ics = buildTripIcs(t, NOW);
    expect(ics).toContain('DTSTART:20260222T093000\r\n');
    expect(ics).toContain('DTEND:20260222T103000\r\n');
    expect(ics).not.toMatch(/DTSTART:\d{8}T\d{6}Z/);
  });

  it('rolls a late activity into the next calendar day', () => {
    const t = trip([dest({ days: [{ id: 'x', date: '2026-02-28', label: null, color_hex: null, order_index: 0, activities: [activity({ time: '23:30:15' })] }] })]);
    const ics = buildTripIcs(t, NOW);
    expect(ics).toContain('DTSTART:20260228T233015');
    expect(ics).toContain('DTEND:20260301T003015');
  });

  it('writes an activity without a time as all-day with an exclusive end', () => {
    const ics = buildTripIcs(trip(), NOW);
    expect(ics).toContain('DTSTART;VALUE=DATE:20260222\r\nDTEND;VALUE=DATE:20260223\r\nSUMMARY:Senso-ji');
  });

  it('treats an invalid time as all-day', () => {
    const t = trip([dest({ days: [{ id: 'x', date: '2026-02-22', label: null, color_hex: null, order_index: 0, activities: [activity({ time: '25:99' })] }] })]);
    expect(buildTripIcs(t, NOW)).toContain('SUMMARY:Senso-ji');
    expect(buildTripIcs(t, NOW)).not.toMatch(/DTSTART:2026/);
  });

  it('writes the destination as an all-day range ending the day after the last night', () => {
    const ics = buildTripIcs(trip(), NOW);
    expect(ics).toContain('DTSTART;VALUE=DATE:20260222\r\nDTEND;VALUE=DATE:20260226\r\nSUMMARY:Tokyo');
  });

  it('crosses a month and a leap day without drift', () => {
    const t = trip([dest({ start_date: '2028-02-28', end_date: '2028-02-29', days: [] })]);
    expect(buildTripIcs(t, NOW)).toContain('DTEND;VALUE=DATE:20280301');
  });

  it('writes hotel check-in and check-out as all-day events', () => {
    const t = trip([
      dest({
        days: [],
        hotel: { id: 'h1', name: 'Hotel Gracery, Shinjuku', lat: 35.69, lng: 139.7, check_in_date: '2026-02-22', check_out_date: '2026-02-25', url: 'https://example.com/h' },
      }),
    ]);
    const ics = buildTripIcs(t, NOW);
    expect(ics).toContain('UID:hotel-in-h1@travelmap.invalid');
    expect(ics).toContain('SUMMARY:Check-in: Hotel Gracery\\, Shinjuku');
    expect(ics).toContain('DTSTART;VALUE=DATE:20260225\r\nDTEND;VALUE=DATE:20260226\r\nSUMMARY:Check-out');
    expect(ics).toContain('URL:https://example.com/h');
  });

  it('escapes notes and marks optional activities tentative', () => {
    const t = trip([dest({ days: [{ id: 'x', date: '2026-02-22', label: null, color_hex: null, order_index: 0, activities: [activity({ notes: 'Bring cash; arrive early,\nno cards', is_optional: true })] }] })]);
    const ics = buildTripIcs(t, NOW);
    expect(ics).toContain('DESCRIPTION:Bring cash\\; arrive early\\,\\nno cards');
    expect(ics).toContain('STATUS:TENTATIVE');
  });

  it('adds GEO for real places only, and ignores non-http URLs', () => {
    const t = trip([dest({ days: [{ id: 'x', date: '2026-02-22', label: null, color_hex: null, order_index: 0, activities: [
      activity({ id: 'p', lat: '35.7', lng: '139.8', maps_url: 'javascript:alert(1)' }),
      activity({ id: 'g', name: 'Free time', is_generic: true }),
    ] }] })]);
    const ics = buildTripIcs(t, NOW);
    expect(ics).toContain('GEO:35.7;139.8');
    expect(ics).not.toContain('javascript:');
    expect(ics.match(/^GEO:/gm)).toHaveLength(2); // stay + the real place, not the generic one
  });

  it('skips undated destinations and days with a bad date', () => {
    const t = trip([dest({ start_date: null, end_date: null, days: [{ id: 'x', date: 'not-a-date', label: null, color_hex: null, order_index: 0, activities: [activity()] }] })]);
    expect(countIcsEvents(t)).toBe(0);
  });

  it('shows a reversed destination range as its start day', () => {
    const t = trip([dest({ start_date: '2026-03-05', end_date: '2026-03-01', days: [] })]);
    expect(buildTripIcs(t, NOW)).toContain('DTSTART;VALUE=DATE:20260305\r\nDTEND;VALUE=DATE:20260306');
  });

  it('folds long lines in the final document', () => {
    const t = trip([dest({ days: [{ id: 'x', date: '2026-02-22', label: null, color_hex: null, order_index: 0, activities: [activity({ notes: '東京'.repeat(60) })] }] })]);
    const enc = new TextEncoder();
    for (const line of buildTripIcs(t, NOW).split('\r\n')) expect(enc.encode(line).length).toBeLessThanOrEqual(75);
  });

  it.each(['America/Los_Angeles', 'Pacific/Auckland', 'UTC', 'Asia/Tokyo'])(
    'never shifts a date by timezone (%s)',
    (tz) => {
      process.env.TZ = tz;
      const t = trip([dest({ days: [{ id: 'x', date: '2026-03-08', label: null, color_hex: null, order_index: 0, activities: [activity({ time: '00:30' })] }] })]);
      const ics = buildTripIcs(t, NOW);
      expect(ics).toContain('DTSTART:20260308T003000');
      expect(ics).toContain('DTSTART;VALUE=DATE:20260222');
    },
  );
});

describe('icsFileName', () => {
  it('slugs the trip name', () => {
    expect(icsFileName('Japón 2026 / Feb–Mar')).toBe('japon-2026-feb-mar.ics');
  });
  it('falls back for an empty name', () => {
    expect(icsFileName('')).toBe('trip.ics');
    expect(icsFileName(null)).toBe('trip.ics');
  });
});
