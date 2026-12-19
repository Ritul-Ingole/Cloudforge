import { enqueueOutbox, claimDueRetries } from '@cloudforge/db';
import type { ScheduledJob } from '../runner.js';

const BATCH = 50;
const TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * `retry_wait` operations whose `next_attempt_at` has passed (by the injected clock) go back to
 * `queued` through the transition service, each with a new outbox row.
 */
export const retryDispatchJob: ScheduledJob = {
  name: 'retry-dispatch',
  intervalMs: 15_000,
  async run({ deps, now }) {
    let requeued = 0;
    await deps.db.withTransaction(
      async (tx) => {
        for (const due of await claimDueRetries(tx, now(), BATCH)) {
          const op = await tx.forOrg(due.organizationId).operations.get(due.id);
          if (op === null) continue;
          await deps.services.transitions.operation(tx, {
            organizationId: op.organizationId,
            operationId: op.id,
            to: 'queued',
          });
          await enqueueOutbox(tx, {
            organizationId: op.organizationId,
            operationId: op.id,
            correlationId: op.correlationId,
          });
          requeued += 1;
        }
      },
      { timeoutMs: TRANSACTION_TIMEOUT_MS },
    );
    return { requeued };
  },
};
