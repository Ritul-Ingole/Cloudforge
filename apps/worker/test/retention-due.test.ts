import { describe, expect, it } from 'vitest';
import { retentionDue } from '../src/scheduler/jobs/retention.js';

const at = (iso: string): Date => new Date(`${iso}Z`);

describe('retentionDue', () => {
  it('is due when there was no run', () => {
    expect(retentionDue(at('2027-03-10T10:00:00'), null)).toBe(true);
  });

  it('is due when the last run is 25 hours old', () => {
    expect(retentionDue(at('2027-03-10T10:00:00'), at('2027-03-09T09:00:00'))).toBe(true);
  });

  it('is not due when it ran today at 03:10 and it is now 10:00', () => {
    expect(retentionDue(at('2027-03-10T10:00:00'), at('2027-03-10T03:10:00'))).toBe(false);
  });

  it('is due when it ran yesterday at 03:10 and it is now 03:30', () => {
    expect(retentionDue(at('2027-03-10T03:30:00'), at('2027-03-09T03:10:00'))).toBe(true);
  });

  it('is not due at 02:59 when it ran yesterday at 03:10', () => {
    expect(retentionDue(at('2027-03-10T02:59:00'), at('2027-03-09T03:10:00'))).toBe(false);
  });

  it('is due at exactly 03:00 when it ran yesterday at 03:10', () => {
    expect(retentionDue(at('2027-03-10T03:00:00'), at('2027-03-09T03:10:00'))).toBe(true);
  });

  it('is due after 24 hours even before 03:00', () => {
    expect(retentionDue(at('2027-03-10T02:00:00'), at('2027-03-09T01:00:00'))).toBe(true);
  });
});
