import { extendLease } from '@cloudforge/db';
import type { FencedKey } from '@cloudforge/db';
import type { WorkerDeps } from '../deps.js';

/** Visibility given to the queue message on every heartbeat (QUEUE_AND_WORKER section 4). */
const MESSAGE_VISIBILITY_SECONDS = 60;

/**
 * Every `heartbeatMs`: extends the lease with a fenced update and the queue visibility, and reads
 * `cancel_requested_at`. Zero rows means the lease is lost: `onLeaseLost` runs and the timer stops.
 * Other errors are logged and retried on the next tick.
 */
export function startHeartbeat(
  deps: WorkerDeps,
  input: { key: FencedKey; receiptHandle: string; onCancelRequested(): void; onLeaseLost(): void },
): { stop(): void } {
  let stopped = false;
  let busy = false;
  const timer = setInterval(() => {
    if (busy || stopped) return;
    busy = true;
    void tick().finally(() => {
      busy = false;
    });
  }, deps.timing.heartbeatMs);

  async function tick(): Promise<void> {
    try {
      const lease = await extendLease(deps.db, input.key);
      if (stopped) return;
      if (lease === null) {
        stop();
        input.onLeaseLost();
        return;
      }
      if (lease.cancelRequestedAt !== null) input.onCancelRequested();
      await deps.queue.extendVisibility(input.receiptHandle, MESSAGE_VISIBILITY_SECONDS);
    } catch {
      deps.logger.warn({ operationId: input.key.id }, 'heartbeat failed');
    }
  }

  function stop(): void {
    stopped = true;
    clearInterval(timer);
  }

  return { stop };
}
