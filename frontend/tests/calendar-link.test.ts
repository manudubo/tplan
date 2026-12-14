// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { CALENDAR_TEXT, calendarErrorText, googleSubscribeUrl, isPrivateHost, webcalUrl } from '@/modules/calendarLink';
import { calendarFeedUrl } from '@/api/calendarApi';

const FEED = 'https://trips.example.org/api/calendar/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCde.ics';

describe('calendar addresses', () => {
  it('webcal swaps only the scheme', () => {
    expect(webcalUrl(FEED)).toBe('webcal://trips.example.org/api/calendar/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCde.ics');
    expect(webcalUrl('http://h.example/x.ics')).toBe('webcal://h.example/x.ics');
  });

  it("Google's add-by-URL page carries the webcal address encoded in cid, and nothing else", () => {
    const url = new URL(googleSubscribeUrl(FEED));
    expect(url.origin + url.pathname).toBe('https://calendar.google.com/calendar/r');
    expect([...url.searchParams.keys()]).toEqual(['cid']);
    expect(url.searchParams.get('cid')).toBe(webcalUrl(FEED));
  });

  it('builds the feed address on the API origin, whatever the API base is', () => {
    // VITE_API_URL is http://localhost:8787/api in tests; the server path starts with /api.
    const url = calendarFeedUrl('/api/calendar/TOKEN.ics');
    expect(url).toMatch(/^https?:\/\/[^/]+\/api\/calendar\/TOKEN\.ics$/);
    expect(url).not.toContain('/api/api/');
  });
});

describe('isPrivateHost', () => {
  it.each([
    'http://localhost:8787/api/calendar/x.ics',
    'https://box.local/api/calendar/x.ics',
    'https://nas.lan/x',
    'http://127.0.0.1/x',
    'http://10.1.2.3/x',
    'http://172.16.0.9/x',
    'http://172.31.255.1/x',
    'http://192.168.1.20/x',
    'http://169.254.1.1/x',
    'http://100.64.0.5/x',
    'http://100.127.255.255/x',
    'http://[::1]/x',
  ])('%s is private', (url) => {
    expect(isPrivateHost(url)).toBe(true);
  });

  it.each([
    'https://trips.example.org/x',
    'http://172.32.0.1/x',
    'http://100.128.0.1/x',
    'http://192.169.1.1/x',
    'http://8.8.8.8/x',
    'not a url',
  ])('%s is not flagged', (url) => {
    expect(isPrivateHost(url)).toBe(false);
  });
});

describe('words', () => {
  it('say who can see the link and what is never in it', () => {
    expect(CALENDAR_TEXT.privacy).toMatch(/Anyone who has this link can see the whole plan/);
    expect(CALENDAR_TEXT.contents).toMatch(/Booking codes, the budget and the people on the trip are never included/);
    expect(CALENDAR_TEXT.refresh).toMatch(/Google Calendar can take much longer/);
  });

  it('every error status has its own sentence, and a network failure is explained', () => {
    const texts = [429, 403, 404, undefined].map(calendarErrorText);
    expect(new Set(texts).size).toBe(4);
    for (const t of texts) expect(t.length).toBeGreaterThan(20);
  });
});
