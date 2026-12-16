'use client';

import { Tooltip } from './tooltip';

const UNITS: [limitMs: number, divisor: number, unit: Intl.RelativeTimeFormatUnit][] = [
  [60_000, 1000, 'second'],
  [3_600_000, 60_000, 'minute'],
  [86_400_000, 3_600_000, 'hour'],
  [Number.POSITIVE_INFINITY, 86_400_000, 'day'],
];

/** "5 minutes ago" / "in 2 hours" relative to `now`. */
export function relativeTime(target: Date, now: Date): string {
  const diff = target.getTime() - now.getTime();
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [limit, divisor, unit] of UNITS) {
    if (Math.abs(diff) < limit) return formatter.format(Math.round(diff / divisor), unit);
  }
  return formatter.format(Math.round(diff / 86_400_000), 'day');
}

/** Relative text in a `<time dateTime>` element; the absolute UTC time is in the tooltip. */
export function Timestamp({ value, now }: { value: string | Date; now?: Date }) {
  const date = typeof value === 'string' ? new Date(value) : value;
  const iso = date.toISOString();
  return (
    <Tooltip content={`${iso.replace('T', ' ').replace(/\.\d+Z$/, '')} UTC`}>
      <time dateTime={iso} tabIndex={0}>
        {relativeTime(date, now ?? new Date())}
      </time>
    </Tooltip>
  );
}
