import { recordDomainEvent } from '@cloudforge/db';
import type { OperationRow, TxDb } from '@cloudforge/db';
import type { TransitionService } from './transitions.js';

const SYSTEM_INTENT = 'system:delete-intent';

/**
 * A terminal `analyze` operation that stored no result fails its analysis, in the terminal transaction
 * (STATE_MACHINES section 5). The write is conditional on the analysis still being `queued` or `running`,
 * so a stored result is never overwritten and a second call changes nothing. This is the only writer of
 * the failed analysis state and of its `analysis.completed` event.
 */
async function failOpenAnalysis(tx: TxDb, op: OperationRow): Promise<void> {
  if (op.type !== 'analyze' || op.analysisId === null) return;
  const org = tx.forOrg(op.organizationId);
  const analysis = await org.analyses.get(op.analysisId);
  if (analysis === null) return;
  const errorCode =
    op.status === 'cancelled'
      ? 'CANCELLED'
      : op.status === 'failed'
        ? (op.failureCode ?? 'INTERNAL_WORKER_ERROR')
        : 'INTERNAL_WORKER_ERROR';
  const changed = await org.analyses.failIfOpen(analysis.id, errorCode, op.finishedAt ?? new Date());
  if (changed !== 1) return;
  await recordDomainEvent(tx, {
    organizationId: op.organizationId,
    type: 'analysis.completed',
    subject: { kind: 'analysis', id: analysis.id },
    correlationId: op.correlationId,
    causationId: op.id,
    data: {
      analysisId: analysis.id,
      projectId: analysis.projectId,
      status: 'failed',
      componentCount: 0,
      errorCode,
    },
  });
}

/**
 * Runs inside the transaction that ends an operation and starts whatever work is waiting. A pending
 * delete intent wins over everything else.
 *
 * Owner decisions on STATE_MACHINES section 6 (pack text to fix later): the environment goes straight to
 * `deleted` only when its status is `pending`, it has no resources and it was never applied; in every
 * other status a destroy operation is queued. An environment in `needs_intervention` is left alone, so
 * a failed destroy cannot queue another one in a loop.
 *
 * @see docs/specs/STATE_MACHINES.md#6-intent-processing
 */
export async function onOperationTerminal(tx: TxDb, svc: TransitionService, op: OperationRow): Promise<void> {
  await failOpenAnalysis(tx, op);
  if (op.environmentId === null) return;
  const org = tx.forOrg(op.organizationId);
  const env = await org.environments.get(op.environmentId);
  if (env === null) return;

  if (env.deleteRequestedAt !== null && env.status !== 'deleting' && env.status !== 'deleted') {
    if (env.status === 'needs_intervention') return;
    const resources = await org.environments.countLiveResources(env.id);
    if (env.status === 'pending' && resources === 0 && env.lastAppliedPlanId === null) {
      if (env.openPlanId !== null) {
        await svc.plan(tx, {
          organizationId: env.organizationId,
          planId: env.openPlanId,
          to: 'superseded',
          reason: 'delete_requested',
          trace: { correlationId: op.correlationId, causationId: op.id },
        });
      }
      await svc.environment(tx, {
        organizationId: env.organizationId,
        environmentId: env.id,
        to: 'deleted',
        event: {
          operationId: op.id,
          reason: 'delete_requested',
          correlationId: op.correlationId,
          causationId: op.id,
        },
      });
    } else if (env.activeOperationId === null) {
      await svc.claimEnvironmentMutex(tx, {
        organizationId: env.organizationId,
        environmentId: env.id,
        operation: {
          type: 'destroy',
          requestedBy: env.deleteRequestedBy ?? SYSTEM_INTENT,
          reason: env.deleteReason,
          correlationId: op.correlationId,
          causationId: op.id,
        },
      });
    }
    return;
  }

  if (op.type === 'apply' && op.status === 'outcome_unknown' && env.activeOperationId === null) {
    await svc.claimEnvironmentMutex(tx, {
      organizationId: env.organizationId,
      environmentId: env.id,
      operation: {
        type: 'reconcile',
        requestedBy: SYSTEM_INTENT,
        correlationId: op.correlationId,
        causationId: op.id,
      },
    });
  }
}
