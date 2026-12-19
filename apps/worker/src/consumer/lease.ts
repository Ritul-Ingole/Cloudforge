import { acquireOperationLease, fencedUpdateOperation } from '@cloudforge/db';
import type { FencedKey, OperationRow } from '@cloudforge/db';
import { recordDomainEvent } from '@cloudforge/db';
import type { WorkerDeps } from '../deps.js';

export type Lease = { fencingToken: bigint; attemptCount: number };

/** Takes the lease with the SQL of QUEUE_AND_WORKER section 4. Null when another worker won. */
export function tryAcquireLease(deps: WorkerDeps, op: OperationRow): Promise<Lease | null> {
  return acquireOperationLease(deps.db, {
    operationId: op.id,
    organizationId: op.organizationId,
    workerId: deps.workerId,
  });
}

/**
 * Records the attempt and, only when the operation has no `operation.started` event yet,
 * that event. Runs in one transaction behind a fenced update. An attempt that an interrupt gave
 * back is reused, so the event cannot be written twice.
 */
export async function startAttempt(
  deps: WorkerDeps,
  op: OperationRow,
  key: FencedKey,
  lease: Lease,
): Promise<void> {
  await deps.db.withTransaction(async (tx) => {
    await fencedUpdateOperation(tx, key, {});
    const org = tx.forOrg(op.organizationId);
    await org.operationAttempts.start({
      operationId: op.id,
      attemptNumber: lease.attemptCount,
      workerId: deps.workerId,
      fencingToken: lease.fencingToken,
      startedAt: deps.clock.now(),
    });
    if (await org.operationAttempts.hasStartedEvent(op.id)) return;
    await recordDomainEvent(tx, {
      organizationId: op.organizationId,
      type: 'operation.started',
      subject: { kind: 'operation', id: op.id },
      environmentId: op.environmentId,
      correlationId: op.correlationId,
      data: { operationId: op.id, type: op.type, attempt: lease.attemptCount },
    });
  });
}
