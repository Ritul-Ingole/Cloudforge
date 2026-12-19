import { expireOpenPlan } from '@cloudforge/application';
import { listPlansWithExpiredExecution } from '@cloudforge/db';
import type { ScheduledJob } from '../runner.js';

const BATCH = 50;
const TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * Plans in `awaiting_approval` or `approved` whose execution plan expired (by the injected clock) become
 * `expired`, and their active approvals are invalidated. Each plan is handled in its own transaction.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export const planExpiryJob: ScheduledJob = {
  name: 'plan-expiry',
  intervalMs: 300_000,
  async run({ deps, now, logger }) {
    const at = now();
    let expired = 0;
    let failed = 0;
    for (const due of await listPlansWithExpiredExecution(deps.db, at, BATCH)) {
      try {
        const changed = await deps.db.withTransaction(
          (tx) =>
            expireOpenPlan(tx, deps.services.transitions, due.organizationId, due.id, {
              reason: 'execution_plan_expired',
              executionExpiredBefore: at,
            }),
          { timeoutMs: TRANSACTION_TIMEOUT_MS },
        );
        if (changed) expired += 1;
      } catch (err) {
        failed += 1;
        logger.warn({ err, planId: due.id }, 'plan-expiry: could not expire plan');
      }
    }
    return { expired, failed };
  },
};
