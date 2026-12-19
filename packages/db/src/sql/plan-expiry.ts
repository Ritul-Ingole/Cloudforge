import type { Db } from '../db.js';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

export type PlanRef = { id: string; organizationId: string };

/**
 * Lists up to `limit` plans in `awaiting_approval` or `approved` whose execution plan expired at or
 * before `now`, oldest first. Read-only: the caller re-checks each plan inside its own transaction.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export async function listPlansWithExpiredExecution(
  db: Db | TxDb,
  now: Date,
  limit = 50,
): Promise<PlanRef[]> {
  const rows = await clientOf(db).$queryRaw<{ id: string; organization_id: string }[]>`
    SELECT p.id::text AS id, p.organization_id::text AS organization_id
      FROM plans p
      JOIN execution_plans ep ON ep.organization_id = p.organization_id AND ep.id = p.execution_plan_id
     WHERE p.status IN ('awaiting_approval', 'approved') AND ep.expires_at <= ${now}::timestamptz
     ORDER BY ep.expires_at, p.id
     LIMIT ${limit}`;
  return rows.map((r) => ({ id: r.id, organizationId: r.organization_id }));
}

/** Plans of one organization in `awaiting_approval` or `approved`, ordered by id. */
export async function listPlansOpenForApproval(db: Db | TxDb, organizationId: string): Promise<PlanRef[]> {
  const rows = await clientOf(db).$queryRaw<{ id: string; organization_id: string }[]>`
    SELECT id::text AS id, organization_id::text AS organization_id
      FROM plans
     WHERE organization_id = ${organizationId}::uuid AND status IN ('awaiting_approval', 'approved')
     ORDER BY id`;
  return rows.map((r) => ({ id: r.id, organizationId: r.organization_id }));
}
