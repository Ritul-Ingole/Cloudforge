import { delay } from '@cloudforge/core';

/**
 * Calls `fn` until it returns something other than `undefined` or `false`, then returns that
 * value. An error thrown by `fn` counts as "not yet". Throws when `timeoutMs` passes, with the last
 * error as `cause`. Use this instead of fixed sleeps in tests.
 */
export async function waitFor<T>(
  fn: () => Promise<T | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const intervalMs = opts.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${String(timeoutMs)} ms`, { cause: lastError });
    }
    await delay(intervalMs);
  }
}
