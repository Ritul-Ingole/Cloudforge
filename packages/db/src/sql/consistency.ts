import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';
import { OUTBOX_TOPIC_OPERATIONS } from '../writers/outbox.js';

/** Statuses with no outgoing transition (STATE_MACHINES sections 3 and 4). */
const TERMINAL_OPERATION_STATUSES = ['succeeded', 'failed', 'cancelled', 'outcome_unknown'];
const TERMINAL_PLAN_STATUSES = ['rejected', 'applied', 'failed', 'superseded', 'expired', 'cancelled'];

/** A queued operation nobody is going to pick up. */
export type StuckOperation = { id: string; organizationId: string; correlationId: string };

export type MutexRepair = { environmentId: string; organizationId: string; referenceId: string };

type RepairRow = { environment_id: string; organization_id: string; reference_id: string };

/**
 * Clears `environments.active_operation_id` when it points at a missing or finished operation, and
 * bumps the environment version. `now` comes from the caller's clock.
 */
export async function repairStaleOperationMutexes(tx: TxDb, now: Date): Promise<MutexRepair[]> {
  const rows = await clientOf(tx).$queryRaw<RepairRow[]>`
    UPDATE environments e
       SET active_operation_id = NULL, version = e.version + 1, updated_at = ${now}::timestamptz
     WHERE e.active_operation_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM operations o
          WHERE o.id = e.active_operation_id AND o.organization_id = e.organization_id
            AND o.status::text <> ALL (${TERMINAL_OPERATION_STATUSES}::text[]))
    RETURNING e.id::text AS environment_id, e.organization_id::text AS organization_id,
              e.active_operation_id::text AS reference_id`;
  return rows.map((r) => ({
    environmentId: r.environment_id,
    organizationId: r.organization_id,
    referenceId: r.reference_id,
  }));
}

/** Clears `environments.open_plan_id` when it points at a missing or terminal plan. */
export async function repairStalePlanMutexes(tx: TxDb, now: Date): Promise<MutexRepair[]> {
  const rows = await clientOf(tx).$queryRaw<RepairRow[]>`
    UPDATE environments e
       SET open_plan_id = NULL, version = e.version + 1, updated_at = ${now}::timestamptz
     WHERE e.open_plan_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM plans p
          WHERE p.id = e.open_plan_id AND p.organization_id = e.organization_id
            AND p.status::text <> ALL (${TERMINAL_PLAN_STATUSES}::text[]))
    RETURNING e.id::text AS environment_id, e.organization_id::text AS organization_id,
              e.open_plan_id::text AS reference_id`;
  return rows.map((r) => ({
    environmentId: r.environment_id,
    organizationId: r.organization_id,
    referenceId: r.reference_id,
  }));
}

/**
 * Locks queued operations that were last touched more than 5 minutes before `now`, are due, and
 * have no unpublished outbox row. `now` comes from the caller's clock.
 */
export async function claimStuckQueuedOperations(
  tx: TxDb,
  now: Date,
  limit = 100,
): Promise<StuckOperation[]> {
  const rows = await clientOf(tx).$queryRaw<
    { id: string; organization_id: string; correlation_id: string }[]
  >`
    SELECT o.id::text AS id, o.organization_id::text AS organization_id, o.correlation_id::text AS correlation_id
      FROM operations o
     WHERE o.status = 'queued'
       AND o.updated_at < ${now}::timestamptz - interval '5 minutes'
       AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ${now}::timestamptz)
       AND NOT EXISTS (
         SELECT 1 FROM outbox_messages m
          WHERE m.published_at IS NULL AND m.topic = ${OUTBOX_TOPIC_OPERATIONS}
            AND m.payload->>'operationId' = o.id::text)
     ORDER BY o.updated_at
     LIMIT ${limit}
       FOR UPDATE OF o SKIP LOCKED`;
  return rows.map((r) => ({ id: r.id, organizationId: r.organization_id, correlationId: r.correlation_id }));
}

/** Sets `updated_at` of a queued operation, so the next check waits another 5 minutes. */
export async function touchOperation(tx: TxDb, id: string, now: Date): Promise<void> {
  await clientOf(tx).$executeRaw`
    UPDATE operations SET updated_at = ${now}::timestamptz WHERE id = ${id}::uuid`;
}
