// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { parseTypedTime } from '@/modules/typedTime';

/** WP-07: what the typed time field accepts, what it keeps (HH:MM, 24 hours) and the message for what it refuses. */
describe('parseTypedTime', () => {
  it.each([
    ['0930', '09:30'], ['930', '09:30'], ['9:30', '09:30'], ['09.30', '09:30'], ['9h30', '09:30'], ['21', '21:00'], ['9', '09:00'],
    ['2359', '23:59'], ['0000', '00:00'], ['  18:05  ', '18:05'],
  ])('%s is %s', (typed, saved) => expect(parseTypedTime(typed)).toEqual({ ok: true, value: saved }));

  it.each([
    ['9:30 pm', '21:30'], ['9:30pm', '21:30'], ['9 PM', '21:00'], ['12 am', '00:00'], ['12:15 am', '00:15'], ['12 pm', '12:00'],
    ['9 a. m.', '09:00'], ['9:30 p. m.', '21:30'], ['1130 p', '23:30'],
  ])('12-hour %s is %s', (typed, saved) => expect(parseTypedTime(typed)).toEqual({ ok: true, value: saved }));

  it('nothing typed is no time (the field is cleared)', () => {
    expect(parseTypedTime('')).toEqual({ ok: true, value: '' });
    expect(parseTypedTime('   ')).toEqual({ ok: true, value: '' });
  });

  it.each([['24:00'], ['2530'], ['93'], ['13 pm'], ['0 am']])('%s: the hour is wrong', (typed) =>
    expect(parseTypedTime(typed)).toEqual({ ok: false, error: 'quick.time.errHour' }));

  it.each([['0975'], ['12:60'], ['9:99 am']])('%s: the minutes are wrong', (typed) =>
    expect(parseTypedTime(typed)).toEqual({ ok: false, error: 'quick.time.errMinute' }));

  it.each([['soon'], ['9:3'], ['12345'], ['9:30:00 x'], ['--']])('%s: not a time', (typed) =>
    expect(parseTypedTime(typed)).toEqual({ ok: false, error: 'quick.time.errFormat' }));
});
