import type { TargetConfig } from '@cloudforge/contracts';

/** A held slot. Release it exactly once; a second call does nothing. */
export type SlotRelease = () => void;

type Waiter = { grant(release: SlotRelease): void };

/** The abort reason as an `Error`. */
const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error('The wait for an apply slot was aborted.');
type Slots = { held: number; waiters: Waiter[] };

/** The apply limit of a target: `maxConcurrentApplies`, 1 for aws, none for the simulated target. */
export function applyLimitOf(config: TargetConfig): number | null {
  return config.kind === 'simulated' ? null : config.maxConcurrentApplies;
}

/**
 * Limits how many applies run at once on one target, inside one worker process. Waiters are served in the
 * order they arrived. A waiter whose signal aborts leaves the queue and never takes a slot. Waiting holds
 * no database transaction.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#53-apply
 */
export function createTargetSemaphore() {
  const slots = new Map<string, Slots>();

  function release(targetId: string, state: Slots): void {
    state.held -= 1;
    const next = state.waiters.shift();
    if (next !== undefined) next.grant(makeRelease(targetId, state));
    else if (state.held === 0) slots.delete(targetId);
  }

  function makeRelease(targetId: string, state: Slots): SlotRelease {
    state.held += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release(targetId, state);
    };
  }

  return {
    /**
     * Resolves with a release function when a slot is free. A `limit` of null means no limit. Rejects with
     * the signal's reason when it aborts first.
     */
    acquire(targetId: string, limit: number | null, signal: AbortSignal): Promise<SlotRelease> {
      if (signal.aborted) return Promise.reject(abortError(signal));
      if (limit === null) return Promise.resolve(() => undefined);
      let state = slots.get(targetId);
      if (state === undefined) {
        state = { held: 0, waiters: [] };
        slots.set(targetId, state);
      }
      const current = state;
      if (current.held < limit && current.waiters.length === 0) {
        return Promise.resolve(makeRelease(targetId, current));
      }
      return new Promise<SlotRelease>((resolve, reject) => {
        const waiter: Waiter = {
          grant: (rel) => {
            signal.removeEventListener('abort', onAbort);
            resolve(rel);
          },
        };
        const onAbort = (): void => {
          const index = current.waiters.indexOf(waiter);
          if (index >= 0) current.waiters.splice(index, 1);
          reject(abortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        current.waiters.push(waiter);
      });
    },
    /** Runs `fn` while holding a slot; the slot is released when `fn` ends, also by an error. */
    async run<T>(
      targetId: string,
      limit: number | null,
      signal: AbortSignal,
      fn: () => Promise<T>,
    ): Promise<T> {
      const rel = await this.acquire(targetId, limit, signal);
      try {
        return await fn();
      } finally {
        rel();
      }
    },
    /** Slots held and waiters queued, for tests. */
    stats(targetId: string): { held: number; waiting: number } {
      const state = slots.get(targetId);
      return { held: state?.held ?? 0, waiting: state?.waiters.length ?? 0 };
    },
  };
}

export type TargetSemaphore = ReturnType<typeof createTargetSemaphore>;

/** One semaphore per worker process. */
export const targetSemaphore: TargetSemaphore = createTargetSemaphore();
