// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildTripIcs } from '@/modules/icsExport';
import type { ApiTrip } from '@/types';

// EXPORT-02: the browser half of contracts/calendar-feed-corpus.json. The server half is
// backend/src/calendar/calendar-corpus.test.ts and runs the SAME cases through
// backend/src/calendar/ics.ts (the subscription feed): both must write exactly `expected`, so the
// "Download file" link and the feed never drift apart.

interface Case {
  id: string;
  note: string;
  now: string;
  trip: unknown;
  expected: string[];
}

const corpus = JSON.parse(readFileSync(resolve(__dirname, '../../contracts/calendar-feed-corpus.json'), 'utf8')) as {
  cases: Case[];
};

describe('calendar feed corpus (browser)', () => {
  it('is not empty', () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(5);
  });

  describe.each(corpus.cases)('$id', (c) => {
    it('writes exactly the document the server writes', () => {
      expect(buildTripIcs(c.trip as ApiTrip, new Date(c.now)).split('\r\n')).toEqual(c.expected);
    });
  });
});
