import { describe, expect, it } from 'vitest';
import { formatDuration } from '../src/lib/format';

describe('formatDuration', () => {
  const at = (s: string) => `2027-01-05T10:00:${s}.000Z`;
  it('formats seconds, minutes and hours', () => {
    expect(formatDuration(at('00'), at('12'))).toBe('12 s');
    expect(formatDuration('2027-01-05T10:00:00.000Z', '2027-01-05T10:03:05.000Z')).toBe('3 min 5 s');
    expect(formatDuration('2027-01-05T10:00:00.000Z', '2027-01-05T11:02:00.000Z')).toBe('1 h 2 min');
  });
  it('is null until the operation both started and finished, and for a negative span', () => {
    expect(formatDuration(null, at('12'))).toBeNull();
    expect(formatDuration(at('00'), null)).toBeNull();
    expect(formatDuration(at('12'), at('00'))).toBeNull();
    expect(formatDuration('not a date', at('00'))).toBeNull();
  });
});
