/** Source of the current time. Domain code receives a Clock instead of calling `new Date()`. */
export interface Clock {
  now(): Date;
}

/** Clock backed by the system time. The only place that reads the wall clock. */
export const systemClock: Clock = {
  now: () => new Date(),
};

function toDate(value: Date | string): Date {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new RangeError('Invalid date for fake clock');
  return d;
}

/** Deterministic clock for tests; time only moves through `advance` and `set`. */
export function createFakeClock(
  start: Date | string,
): Clock & { advance(ms: number): void; set(d: Date | string): void } {
  let current = toDate(start);
  return {
    now: () => new Date(current.getTime()),
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
    set(d: Date | string) {
      current = toDate(d);
    },
  };
}
