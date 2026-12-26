import { createTransitionService } from '@cloudforge/application';
import { newId } from '@cloudforge/core';
import type { Clock, Logger, Telemetry } from '@cloudforge/core';
import { claimExpiredLeases, enqueueOutbox, revokeLease } from '@cloudforge/db';
import type { Db } from '@cloudforge/db';
import { UNSAFE_PHASES } from '../consumer/outcome.js';

const BATCH_SIZE = 20;
const REAP_TRANSACTION_TIMEOUT_MS = 30_000;

export type ReapResult = { requeued: number; unknown: number; failed: number; cancelled: number };

/**
 * The lease reaper of QUEUE_AND_WORKER section 8. Takes up to 20 operations whose lease expired more
 * than 30 s ago (by `clock`), marks the attempt `lease_lost`, increments the fencing token so a zombie
 * worker's writes fail, and then:
 * - unsafe phase: `outcome_unknown` (the transition service queues a reconcile for an apply);
 * - `cancel_requested` in a safe phase: `cancelled`;
 * - attempts left: `queued` plus an outbox row (the lost attempt is charged);
 * - otherwise `failed` with `INTERNAL_WORKER_ERROR`.
 * The scheduler (CF-047) runs it every 30 s.
 */
export async function reapExpiredLeases(deps: {
  db: Db;
  clock: Clock;
  logger: Logger;
  telemetry?: Telemetry;
}): Promise<ReapResult> {
  const result: ReapResult = { requeued: 0, unknown: 0, failed: 0, cancelled: 0 };
  const transitions = createTransitionService({ ...deps, ids: { newId } });
  const counted = { requeue: 0, outcome_unknown: 0, fail: 0 };
  await deps.db.withTransaction(
    async (tx) => {
      const now = deps.clock.now();
      for (const lease of await claimExpiredLeases(tx, now, BATCH_SIZE)) {
        const org = tx.forOrg(lease.organizationId);
        const op = await org.operations.get(lease.id);
        if (op === null) continue;
        await revokeLease(tx, lease);
        await org.operationAttempts.finish(op.id, op.attemptCount, {
          outcome: 'lease_lost',
          failureCode: 'LEASE_LOST',
          finishedAt: now,
        });
        const move = (to: Parameters<typeof transitions.operation>[1]['to'], extra = {}) =>
          transitions.operation(tx, { organizationId: op.organizationId, operationId: op.id, to, ...extra });

        if (op.phase !== null && UNSAFE_PHASES[op.type] === op.phase) {
          await move('outcome_unknown', {
            failure: {
              code: 'TF_OUTCOME_UNKNOWN',
              class: 'uncertain',
              message: 'The worker lost its lease in an unsafe phase.',
            },
          });
          result.unknown += 1;
          counted.outcome_unknown += 1;
        } else if (op.status === 'cancel_requested') {
          await move('cancelled');
          result.cancelled += 1;
        } else if (op.attemptCount < op.maxAttempts) {
          await move('queued'); // due at once: next_attempt_at is null or already past
          await enqueueOutbox(tx, {
            organizationId: op.organizationId,
            operationId: op.id,
            correlationId: op.correlationId,
          });
          result.requeued += 1;
          counted.requeue += 1;
        } else {
          await move('failed', {
            failure: {
              code: 'INTERNAL_WORKER_ERROR',
              class: 'retryable',
              message: 'The worker lost its lease and no attempts are left.',
            },
          });
          result.failed += 1;
          counted.fail += 1;
        }
        deps.logger.warn({ operationId: op.id, phase: op.phase }, 'lease reaped');
      }
    },
    { timeoutMs: REAP_TRANSACTION_TIMEOUT_MS },
  );
  // Counted after the transaction committed, so a rollback never counts. A cancelled lease has no action label.
  for (const [action, n] of Object.entries(counted)) {
    if (n > 0) deps.telemetry?.record('cf_reaper_actions_total', n, { action });
  }
  return result;
}
