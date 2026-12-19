import { systemClock } from '@cloudforge/core';
import type { MemoryQueueOptions, MemoryQueueState, QueuePort, ReceivedMessage } from './port.js';

const MAX_RECEIVE_COUNT = 5;
const DEFAULT_VISIBILITY_SECONDS = 60;

type Stored = {
  messageId: string;
  body: string;
  receiveCount: number;
  /** Time (ms) when the message becomes visible; also the end of a delay or an in-flight window. */
  visibleAt: number;
  /** Current receipt handle while in flight; null when the message is waiting. */
  handle: string | null;
};

/**
 * In-memory queue for tests. Ids and receipt handles come from counters, order is FIFO, and all
 * timing uses the injected clock. `receive` never blocks, so `waitSeconds` is ignored.
 * A stale or unknown receipt handle makes `delete` and `extendVisibility` no-ops, because SQS
 * can no longer match the handle once the message was received again or removed.
 */
export function createMemoryQueue(
  opts: MemoryQueueOptions = {},
): QueuePort & { inspect(): MemoryQueueState } {
  const clock = opts.clock ?? systemClock;
  const visibilityMs = (opts.visibilityTimeoutSeconds ?? DEFAULT_VISIBILITY_SECONDS) * 1000;
  const messages: Stored[] = [];
  const dlq: { body: string; receiveCount: number }[] = [];
  let messageCounter = 0;
  let handleCounter = 0;

  const now = () => clock.now().getTime();
  const isWaiting = (m: Stored, t: number) => m.visibleAt <= t;

  /** Moves messages that were received 5 times and are visible again into the DLQ. */
  function redrive(t: number): void {
    for (let i = 0; i < messages.length;) {
      const m = messages[i] as Stored;
      if (isWaiting(m, t) && m.receiveCount >= MAX_RECEIVE_COUNT) {
        dlq.push({ body: m.body, receiveCount: m.receiveCount });
        messages.splice(i, 1);
      } else i += 1;
    }
  }

  const findByHandle = (handle: string) => messages.find((m) => m.handle === handle);

  return {
    send(batch) {
      const t = now();
      for (const m of batch) {
        messageCounter += 1;
        messages.push({
          messageId: `mem-msg-${String(messageCounter)}`,
          body: m.body,
          receiveCount: 0,
          visibleAt: t + (m.delaySeconds ?? 0) * 1000,
          handle: null,
        });
      }
      return Promise.resolve({ failedIds: [] });
    },

    receive(max) {
      const t = now();
      redrive(t);
      const out: ReceivedMessage[] = [];
      for (const m of messages) {
        if (out.length >= Math.min(10, Math.max(1, Math.trunc(max)))) break;
        if (!isWaiting(m, t)) continue;
        handleCounter += 1;
        m.receiveCount += 1;
        m.handle = `mem-handle-${String(handleCounter)}`;
        m.visibleAt = t + visibilityMs;
        out.push({
          messageId: m.messageId,
          receiptHandle: m.handle,
          body: m.body,
          receiveCount: m.receiveCount,
        });
      }
      return Promise.resolve(out);
    },

    extendVisibility(receiptHandle, seconds) {
      const m = findByHandle(receiptHandle);
      if (m) m.visibleAt = now() + seconds * 1000;
      return Promise.resolve();
    },

    delete(receiptHandle) {
      const m = findByHandle(receiptHandle);
      if (m) messages.splice(messages.indexOf(m), 1);
      return Promise.resolve();
    },

    dlqDepth() {
      redrive(now());
      return Promise.resolve(dlq.length);
    },

    ping: () => Promise.resolve(),

    inspect() {
      const t = now();
      redrive(t);
      return {
        visible: messages.filter((m) => isWaiting(m, t)).length,
        inFlight: messages.filter((m) => !isWaiting(m, t) && m.handle !== null).length,
        dlq: dlq.map((d) => ({ ...d })),
        delayed: messages.filter((m) => !isWaiting(m, t) && m.handle === null).length,
      };
    },
  };
}
