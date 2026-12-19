import { expireApproval } from '@cloudforge/application';
import { listDueApprovals } from '@cloudforge/db';
import type { ScheduledJob } from '../runner.js';

const BATCH = 50;
const TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * Active approvals past `expires_at` (by the injected clock) become `expired`, and an `approved` plan
 * goes back to `awaiting_approval` or, when its execution plan expired too, to `expired`. The due rows
 * are listed first; each is then handled in its own transaction so one failure leaves the others alone.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export const approvalExpiryJob: ScheduledJob = {
  name: 'approval-expiry',
  intervalMs: 60_000,
  async run({ deps, now, logger }) {
    const at = now();
    let expired = 0;
    let failed = 0;
    for (const due of await listDueApprovals(deps.db, at, BATCH)) {
      try {
        const changed = await deps.db.withTransaction(
          (tx) => expireApproval(tx, deps.services.transitions, due.organizationId, due.id, at),
          { timeoutMs: TRANSACTION_TIMEOUT_MS },
        );
        if (changed) expired += 1;
      } catch (err) {
        failed += 1;
        logger.warn({ err, approvalId: due.id }, 'approval-expiry: could not expire approval');
      }
    }
    return { expired, failed };
  },
};
