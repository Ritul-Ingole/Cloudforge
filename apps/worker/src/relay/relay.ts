import { NOOP_TELEMETRY, sanitizeLine } from '@cloudforge/core';
import type { Clock, Logger, Telemetry } from '@cloudforge/core';
import { claimOutboxBatch, markFailed, markPublished } from '@cloudforge/db';
import type { Db } from '@cloudforge/db';
import { QueueError } from '@cloudforge/queue';
import type { QueuePort } from '@cloudforge/queue';

const DEFAULT_INTERVAL_MS = 500;
const BATCH_SIZE = 10;
/** One tick sends at most this many batches, so a long backlog cannot hold the loop. */
const MAX_BATCHES_PER_TICK = 50;
const SEND_TIMEOUT_MS = 5000;
/** Longer than the send timeout plus the queries (Prisma's default of 5 s is too short). */
const TRANSACTION_TIMEOUT_MS = 20_000;

export type RelayDeps = {
  db: Db;
  queue: QueuePort;
  clock: Clock;
  logger: Logger;
  /** Pause between ticks. Default 500. */
  intervalMs?: number;
  /** Send timeout. Default 5000; tests lower it. */
  sendTimeoutMs?: number;
  /** Spans and `cf_outbox_publish_failures_total`. Optional. */
  telemetry?: Telemetry;
};

export type Relay = {
  start(): void;
  stop(): Promise<void>;
  tickOnce(): Promise<{ sent: number; failed: number }>;
};

/** Rejects with a QueueError when `work` takes longer than `ms`. A late send is a harmless duplicate. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(new QueueError('QUEUE_UNAVAILABLE', `Queue send timed out after ${String(ms)} ms.`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    work.catch(() => undefined); // a send that fails after the timeout must not become unhandled
  }
}

function describe(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err, i = 0; e instanceof Error && i < 3; e = e.cause, i += 1) parts.push(e.message);
  return sanitizeLine(parts.length > 0 ? parts.join(': ') : 'unknown error');
}

/**
 * The outbox relay of QUEUE_AND_WORKER section 7: claims unpublished rows with `SKIP LOCKED`,
 * keeps the row locks while it sends, and marks the rows in the same transaction. A crash after the
 * send re-sends the rows; the consumer drops duplicates.
 */
export function createRelay(deps: RelayDeps): Relay {
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  const sendTimeoutMs = deps.sendTimeoutMs ?? SEND_TIMEOUT_MS;
  const telemetry = deps.telemetry ?? NOOP_TELEMETRY;
  let running = false;
  let ticking: Promise<unknown> | undefined;
  let timer: NodeJS.Timeout | undefined;

  /** One batch in one transaction. Returns null when there was nothing to send. */
  async function sendBatch(): Promise<{ sent: number; failed: number } | null> {
    return telemetry.withSpan('outbox.relay.batch', {}, (span) =>
      deps.db.withTransaction(
        async (tx) => {
          const rows = await claimOutboxBatch(tx, BATCH_SIZE);
          if (rows.length === 0) return null;
          const messages = rows.map((r) => ({ id: r.id, body: JSON.stringify(r.payload) }));
          let failedIds: string[];
          let error = '';
          try {
            failedIds = (await withTimeout(deps.queue.send(messages), sendTimeoutMs)).failedIds;
            error = 'The queue rejected the message.';
          } catch (err) {
            failedIds = rows.map((r) => r.id);
            error = describe(err);
          }
          const failed = new Set(failedIds);
          await markPublished(
            tx,
            rows.filter((r) => !failed.has(r.id)).map((r) => r.id),
          );
          await markFailed(
            tx,
            rows.filter((r) => failed.has(r.id)).map((r) => ({ id: r.id, error })),
          );
          span.setAttribute('cf.rows', rows.length);
          return { sent: rows.length - failed.size, failed: failed.size };
        },
        { timeoutMs: TRANSACTION_TIMEOUT_MS },
      ),
    );
  }

  async function tick(): Promise<{ sent: number; failed: number }> {
    const total = { sent: 0, failed: 0 };
    try {
      for (let i = 0; i < MAX_BATCHES_PER_TICK; i += 1) {
        const result = await sendBatch();
        if (result === null) break;
        total.sent += result.sent;
        total.failed += result.failed;
        if (result.failed > 0) break; // retry at the next tick instead of spinning on a failing queue
      }
    } finally {
      // The outbox lag gauge belongs to the scheduler leader's `outbox-lag` job, not to every relay.
      if (total.failed > 0) telemetry.record('cf_outbox_publish_failures_total', total.failed);
    }
    return total;
  }

  /** Runs a tick unless one is already running in this process. */
  function guarded(): Promise<{ sent: number; failed: number }> {
    if (ticking !== undefined) return Promise.resolve({ sent: 0, failed: 0 });
    const run = tick().finally(() => {
      ticking = undefined;
    });
    ticking = run;
    return run;
  }

  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      guarded()
        .catch(() => {
          deps.logger.error('outbox relay tick failed');
        })
        .finally(schedule);
    }, intervalMs);
  }

  return {
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    async stop() {
      running = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      await ticking?.catch(() => undefined);
    },
    tickOnce: guarded,
  };
}
