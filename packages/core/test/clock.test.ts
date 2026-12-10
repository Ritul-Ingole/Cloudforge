import { describe, expect, it } from 'vitest';
import { createFakeClock, systemClock } from '../src/clock.js';

describe('systemClock', () => {
  it('returns a valid Date', () => {
    const now = systemClock.now();
    expect(now).toBeInstanceOf(Date);
    expect(Number.isNaN(now.getTime())).toBe(false);
  });
});

describe('createFakeClock', () => {
  it('starts at the given instant (string or Date)', () => {
    expect(createFakeClock('2027-01-05T12:00:00.000Z').now().toISOString()).toBe('2027-01-05T12:00:00.000Z');
    expect(createFakeClock(new Date('2027-01-05T12:00:00.000Z')).now().getTime()).toBe(
      Date.parse('2027-01-05T12:00:00.000Z'),
    );
  });

  it('does not move on its own', () => {
    const clock = createFakeClock('2027-01-05T12:00:00.000Z');
    expect(clock.now().getTime()).toBe(clock.now().getTime());
  });

  it('advances by the given milliseconds', () => {
    const clock = createFakeClock('2027-01-05T12:00:00.000Z');
    clock.advance(1500);
    clock.advance(500);
    expect(clock.now().toISOString()).toBe('2027-01-05T12:00:02.000Z');
  });

  it('can be set to another instant', () => {
    const clock = createFakeClock('2027-01-05T12:00:00.000Z');
    clock.set('2030-06-01T00:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2030-06-01T00:00:00.000Z');
  });

  it('returns copies so callers cannot change the clock', () => {
    const clock = createFakeClock('2027-01-05T12:00:00.000Z');
    clock.now().setUTCFullYear(1999);
    expect(clock.now().toISOString()).toBe('2027-01-05T12:00:00.000Z');
  });

  it('rejects invalid dates', () => {
    expect(() => createFakeClock('not a date')).toThrow(RangeError);
    const clock = createFakeClock('2027-01-05T12:00:00.000Z');
    expect(() => {
      clock.set('nope');
    }).toThrow(RangeError);
  });
});
