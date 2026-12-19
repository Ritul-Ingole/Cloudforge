import { OperationExecuteMessageSchema } from '@cloudforge/contracts';
import { LeaseLostError } from '@cloudforge/db';
import type { FencedKey, OperationRow } from '@cloudforge/db';
import type { ReceivedMessage } from '@cloudforge/queue';
import type { WorkerDeps } from '../deps.js';
import type { HandlerRegistry } from '../handlers/registry.js';
import { createHandlerContext } from './context.js';
import type { HandlerOutcome } from './context.js';
import { startHeartbeat } from './heartbeat.js';
import { startAttempt, tryAcquireLease } from './lease.js';
import type { Lease } from './lease.js';
import { recordOutcome, UNSAFE_PHASES } from './outcome.js';

/** Statuses with no outgoing transition (STATE_MACHINES section 4). */
const TERMINAL_STATUSES: readonly string[] = ['succeeded', 'failed', 'cancelled', 'outcome_unknown'];

/** The longest the queue message is hidden while the operation waits for `next_attempt_at`. */
const MAX_DEFER_SECONDS = 900;

export type Consumer = {
  start(): void;
  /** Stops receiving, lets handlers reach a safe point within the grace period, then aborts them. */
  stop(opts: { graceSeconds: number }): Promise<'clean' | 'forced'>;
};

/**
 * The consumer role of QUEUE_AND_WORKER section 4: long-polls the queue, runs up to `concurrency`
 * operations, and deletes a message only after its outcome transaction has committed.
 */
export function createConsumer(deps: WorkerDeps, registry: HandlerRegistry): Consumer {
  const inFlight = new Set<Promise<void>>();
  const aborts = new Set<AbortController>();
  const state = { stopped: false };
  // A function, so the compiler does not assume the flag stays false across an await.
  const isStopped = (): boolean => state.stopped;
  let wakeIdle: (() => void) | undefined;

  const idle = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      wakeIdle = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  async function loop(): Promise<void> {
    while (!isStopped()) {
      const free = deps.concurrency - inFlight.size;
      if (free <= 0) {
        await Promise.race(inFlight);
        continue;
      }
      let messages: ReceivedMessage[];
      try {
        messages = await deps.queue.receive(Math.min(free, 10), deps.timing.receiveWaitSeconds);
      } catch {
        deps.logger.error('queue receive failed');
        await idle(deps.timing.idleDelayMs);
        continue;
      }
      if (isStopped()) {
        // Hand the messages back at once instead of waiting for the visibility timeout.
        await Promise.allSettled(messages.map((m) => deps.queue.extendVisibility(m.receiptHandle, 0)));
        break;
      }
      if (messages.length === 0) {
        await idle(deps.timing.idleDelayMs);
        continue;
      }
      for (const message of messages) {
        const task: Promise<void> = handleMessage(message)
          .catch(() => {
            // The message stays in the queue and comes back after its visibility timeout.
            deps.logger.error({ messageId: message.messageId }, 'message handling failed');
          })
          .finally(() => inFlight.delete(task));
        inFlight.add(task);
      }
    }
  }

  async function handleMessage(m: ReceivedMessage): Promise<void> {
    const parsed = parseMessage(m.body);
    if (parsed === null) {
      deps.logger.warn({ messageId: m.messageId }, 'poison message');
      deps.metrics.poison += 1;
      await deps.queue.delete(m.receiptHandle);
      return;
    }
    const org = deps.db.forOrg(parsed.organizationId);
    const op = await org.operations.get(parsed.operationId);
    if (op === null || TERMINAL_STATUSES.includes(op.status) || op.status === 'retry_wait') {
      await deps.queue.delete(m.receiptHandle);
      return;
    }
    if (op.status === 'running' || op.status === 'cancel_requested') {
      await deps.queue.delete(m.receiptHandle); // duplicate: the lease holder or the reaper owns it
      return;
    }
    if (op.nextAttemptAt !== null && op.nextAttemptAt.getTime() > deps.clock.now().getTime()) {
      const wait = Math.ceil((op.nextAttemptAt.getTime() - deps.clock.now().getTime()) / 1000);
      await deps.queue.extendVisibility(m.receiptHandle, Math.min(MAX_DEFER_SECONDS, wait));
      return;
    }
    const lease = await tryAcquireLease(deps, op);
    if (lease === null) {
      await deps.queue.delete(m.receiptHandle); // lost the race
      return;
    }
    const key: FencedKey = { id: op.id, organizationId: op.organizationId, fencingToken: lease.fencingToken };
    await startAttempt(deps, op, key, lease);
    await runAttempt(m, op, key, lease);
  }

  async function runAttempt(
    m: ReceivedMessage,
    op: OperationRow,
    key: FencedKey,
    lease: Lease,
  ): Promise<void> {
    const abort = new AbortController();
    aborts.add(abort);
    const handle = createHandlerContext(deps, {
      operation: { ...op, status: 'running', attemptCount: lease.attemptCount },
      key,
      attempt: lease.attemptCount,
      abort,
      isShuttingDown: () => state.stopped,
    });
    const heartbeat = startHeartbeat(deps, {
      key,
      receiptHandle: m.receiptHandle,
      onCancelRequested: () => {
        handle.markCancelRequested();
      },
      onLeaseLost: () => {
        handle.markLeaseLost();
      },
    });
    let outcome: HandlerOutcome | 'lease_lost';
    let failureClass: 'non_retryable' | undefined;
    try {
      const handler = registry[op.type];
      if (handler === undefined) {
        failureClass = 'non_retryable';
        outcome = { kind: 'failed', code: 'INTERNAL_WORKER_ERROR', message: 'handler not implemented' };
      } else {
        outcome = await handler(handle.ctx);
      }
    } catch (err) {
      outcome = err instanceof LeaseLostError ? 'lease_lost' : classifyException(op, handle.currentPhase());
    } finally {
      heartbeat.stop();
      aborts.delete(abort);
    }
    await handle.flushLogs().catch(() => undefined); // a lost lease drops the lines and must not crash

    // After a forced shutdown a handler that was inside the unsafe phase left the provider state unknown.
    if (
      outcome !== 'lease_lost' &&
      abort.signal.reason === 'forced_shutdown' &&
      UNSAFE_PHASES[op.type] === handle.currentPhase()
    ) {
      outcome = {
        kind: 'outcome_unknown',
        code: 'TF_OUTCOME_UNKNOWN',
        message: 'The worker was stopped in an unsafe phase.',
      };
    }

    if (outcome === 'lease_lost') {
      deps.logger.warn({ operationId: op.id }, 'lease lost; leaving the message for the reaper');
      return;
    }
    try {
      await recordOutcome(deps, {
        operation: { ...op, attemptCount: lease.attemptCount },
        key,
        attemptNumber: lease.attemptCount,
        outcome,
        ...(failureClass === undefined ? {} : { failureClass }),
      });
    } catch (err) {
      if (err instanceof LeaseLostError) {
        deps.logger.warn({ operationId: op.id }, 'lease lost while recording the outcome');
        return;
      }
      throw err;
    }
    await deps.queue.delete(m.receiptHandle); // only after the outcome transaction committed
  }

  function classifyException(op: OperationRow, phase: string | null): HandlerOutcome {
    deps.logger.error({ operationId: op.id, phase }, 'handler threw');
    const unsafe = phase !== null && UNSAFE_PHASES[op.type] === phase;
    if (unsafe) {
      return {
        kind: 'outcome_unknown',
        code: 'TF_OUTCOME_UNKNOWN',
        message: 'The handler stopped in an unsafe phase.',
      };
    }
    return { kind: 'failed', code: 'INTERNAL_WORKER_ERROR', message: 'Unexpected worker error.' };
  }

  let loopDone: Promise<void> = Promise.resolve();
  return {
    start() {
      state.stopped = false;
      loopDone = loop().catch(() => {
        deps.logger.error('consumer loop crashed');
      });
    },
    async stop({ graceSeconds }) {
      state.stopped = true;
      wakeIdle?.();
      const settled = (): Promise<void> => Promise.allSettled([...inFlight]).then(() => undefined);
      const within = async (ms: number): Promise<boolean> => {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            resolve(false);
          }, ms);
        });
        const done = settled().then(() => true);
        try {
          return await Promise.race([done, timeout]);
        } finally {
          clearTimeout(timer);
        }
      };
      if (await within(graceSeconds * 1000)) return 'clean';
      for (const abort of aborts) abort.abort('forced_shutdown');
      await within(deps.timing.forcedSettleMs);
      void loopDone;
      return 'forced';
    },
  };
}

function parseMessage(body: string): { operationId: string; organizationId: string } | null {
  try {
    const parsed = OperationExecuteMessageSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
