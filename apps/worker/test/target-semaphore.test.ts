import { TargetConfigSchema } from '@cloudforge/contracts';
import type { TargetConfig } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { applyLimitOf, createTargetSemaphore } from '../src/consumer/target-semaphore.js';

const never = new AbortController().signal;
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('target semaphore', () => {
  it('limit 2 admits two holders and queues the third until one releases', async () => {
    const sem = createTargetSemaphore();
    const a = await sem.acquire('t1', 2, never);
    const b = await sem.acquire('t1', 2, never);
    let third = false;
    const pending = sem.acquire('t1', 2, never).then((release) => {
      third = true;
      return release;
    });
    await tick();
    expect(third).toBe(false);
    expect(sem.stats('t1')).toEqual({ held: 2, waiting: 1 });
    a();
    const c = await pending;
    expect(third).toBe(true);
    expect(sem.stats('t1')).toEqual({ held: 2, waiting: 0 });
    b();
    c();
    expect(sem.stats('t1')).toEqual({ held: 0, waiting: 0 });
  });

  it('serves waiters first in, first out', async () => {
    const sem = createTargetSemaphore();
    const first = await sem.acquire('t', 1, never);
    const order: number[] = [];
    const waiting = [1, 2, 3].map((n) =>
      sem.acquire('t', 1, never).then((release) => {
        order.push(n);
        release();
      }),
    );
    first();
    await Promise.all(waiting);
    expect(order).toEqual([1, 2, 3]);
  });

  it('frees the slot when the work throws', async () => {
    const sem = createTargetSemaphore();
    await expect(sem.run('t', 1, never, () => Promise.reject(new Error('apply failed')))).rejects.toThrow(
      'apply failed',
    );
    expect(sem.stats('t')).toEqual({ held: 0, waiting: 0 });
    await expect(sem.run('t', 1, never, () => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('does not let different targets block each other', async () => {
    const sem = createTargetSemaphore();
    const a = await sem.acquire('a', 1, never);
    const b = await sem.acquire('b', 1, never);
    expect(sem.stats('a').held).toBe(1);
    expect(sem.stats('b').held).toBe(1);
    a();
    b();
  });

  it('release is idempotent: a second call does not free a slot that another holder owns', async () => {
    const sem = createTargetSemaphore();
    const a = await sem.acquire('t', 1, never);
    a();
    const b = await sem.acquire('t', 1, never);
    a();
    expect(sem.stats('t').held).toBe(1);
    b();
  });

  it('an aborted waiter leaves the queue and never takes or leaks a slot', async () => {
    const sem = createTargetSemaphore();
    const holder = await sem.acquire('t', 1, never);
    const abort = new AbortController();
    const waiter = sem.acquire('t', 1, abort.signal);
    const survivor = sem.acquire('t', 1, never);
    expect(sem.stats('t')).toEqual({ held: 1, waiting: 2 });
    abort.abort(new Error('cancelled'));
    await expect(waiter).rejects.toThrow('cancelled');
    expect(sem.stats('t')).toEqual({ held: 1, waiting: 1 });
    holder();
    const release = await survivor;
    expect(sem.stats('t')).toEqual({ held: 1, waiting: 0 });
    release();
    expect(sem.stats('t')).toEqual({ held: 0, waiting: 0 });
  });

  it('rejects at once when the signal is already aborted, without queuing', async () => {
    const sem = createTargetSemaphore();
    const abort = new AbortController();
    abort.abort(new Error('gone'));
    await expect(sem.acquire('t', 1, abort.signal)).rejects.toThrow('gone');
    expect(sem.stats('t')).toEqual({ held: 0, waiting: 0 });
  });

  it('a limit of null means no limit', async () => {
    const sem = createTargetSemaphore();
    const releases = await Promise.all(Array.from({ length: 50 }, () => sem.acquire('sim', null, never)));
    expect(sem.stats('sim')).toEqual({ held: 0, waiting: 0 });
    for (const release of releases) release();
  });
});

describe('applyLimitOf', () => {
  it('reads the limit from the target config: simulated none, local_docker its setting, aws 1', () => {
    expect(applyLimitOf(TargetConfigSchema.parse({ kind: 'simulated' }))).toBeNull();
    expect(applyLimitOf(TargetConfigSchema.parse({ kind: 'local_docker' }))).toBe(2);
    expect(applyLimitOf(TargetConfigSchema.parse({ kind: 'local_docker', maxConcurrentApplies: 4 }))).toBe(4);
    // Only `kind` and the limit are read, so the rest of an aws config does not matter here.
    expect(applyLimitOf({ kind: 'aws', maxConcurrentApplies: 1 } as unknown as TargetConfig)).toBe(1);
  });
});
