import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delay } from '../src/delay.js';

describe('delay', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves only after the requested time', async () => {
    let done = false;
    const p = delay(1000).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
  });

  it('rejects with AbortError when aborted while waiting, and clears the timer', async () => {
    const controller = new AbortController();
    const p = delay(10_000, controller.signal);
    const assertion = expect(p).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects immediately with AbortError when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(delay(10_000, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a later abort once it has resolved', async () => {
    const controller = new AbortController();
    const p = delay(5, controller.signal);
    await vi.advanceTimersByTimeAsync(5);
    await expect(p).resolves.toBeUndefined();
    controller.abort();
  });
});
