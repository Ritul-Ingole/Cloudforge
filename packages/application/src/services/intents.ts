import { recordDomainEvent } from '@cloudforge/db';
import type { EnvironmentRow, OperationRow, TxDb } from '@cloudforge/db';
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
 * A terminal `prepare` operation ends its plan while the plan is still `preparing` (STATE_MACHINES section 2):
 * a failed operation fails the plan with the failure code as reason, a cancelled one cancels it. With a delete
 * intent on the environment the plan is superseded instead (STATE_MACHINES section 7: "plan -> superseded when
 * it ends"). Any other plan status is left alone, which also makes the call idempotent: the store phase moves
 * the plan itself, and a cancel of a waiting prepare reaches this code first. The transition service releases
 * `open_plan_id` and emits the event once.
 */
async function endPreparingPlan(tx: TxDb, svc: TransitionService, op: OperationRow): Promise<void> {
  if (op.type !== 'prepare' || op.planId === null || op.environmentId === null) return;
  if (op.status !== 'failed' && op.status !== 'cancelled') return;
  const org = tx.forOrg(op.organizationId);
  // Lock order: environment, then plan.
  const env = await org.environments.lock(op.environmentId);
  const plan = await org.plans.lock(op.planId);
  if (plan?.status !== 'preparing') return;
  const intent = env?.deleteRequestedAt != null;
  await svc.plan(tx, {
    organizationId: op.organizationId,
    planId: plan.id,
    to: intent ? 'superseded' : op.status === 'failed' ? 'failed' : 'cancelled',
    reason: intent
      ? 'delete_requested'
      : op.status === 'failed'
        ? (op.failureCode ?? 'INTERNAL_WORKER_ERROR')
        : 'prepare_cancelled',
    trace: { correlationId: op.correlationId, causationId: op.id },
  });
}

/**
 * A terminal `apply` operation ends the entities it was working on, while the plan is still `applying`: a
 * failed or cancelled operation fails the plan (reason: the failure code, or `CANCELLED`) and moves an
 * environment in `provisioning` or `updating` to `failed` (`environment.failed` carries the failure code).
 * `outcome_unknown` changes nothing, because reconcile decides. A plan in any other status is left alone,
 * which makes the call idempotent. A cancelled apply of an environment with a delete intent also supersedes
 * its still `approved` plan, which invalidates the approval (STATE_MACHINES section 7).
 *
 * Owner decision: this fills a gap in the pack, which lets the handler finish these entities only on success.
 */
async function endApplyingEntities(tx: TxDb, svc: TransitionService, op: OperationRow): Promise<void> {
  if (op.type !== 'apply' || op.planId === null || op.environmentId === null) return;
  if (op.status !== 'failed' && op.status !== 'cancelled') return;
  const org = tx.forOrg(op.organizationId);
  const trace = { correlationId: op.correlationId, causationId: op.id };
  // Lock order: environment, then plan.
  const env = await org.environments.lock(op.environmentId);
  const plan = await org.plans.lock(op.planId);
  if (env === null || plan === null) return;
  const code = op.status === 'failed' ? (op.failureCode ?? 'INTERNAL_WORKER_ERROR') : 'CANCELLED';
  if (plan.status === 'approved' && op.status === 'cancelled' && env.deleteRequestedAt !== null) {
    await svc.plan(tx, {
      organizationId: op.organizationId,
      planId: plan.id,
      to: 'superseded',
      reason: 'delete_requested',
      trace,
    });
    return;
  }
  if (plan.status !== 'applying') return;
  await svc.plan(tx, {
    organizationId: op.organizationId,
    planId: plan.id,
    to: 'failed',
    reason: code,
    trace,
  });
  if (env.status === 'provisioning' || env.status === 'updating') {
    await svc.environment(tx, {
      organizationId: op.organizationId,
      environmentId: env.id,
      to: 'failed',
      event: { operationId: op.id, failureCode: code, ...trace },
    });
  }
}

/**
 * A `reconcile` operation that failed for good (its attempts ran out) leaves an environment that an unknown
 * outcome or a destroy left in `provisioning`, `updating` or `deleting` in `needs_intervention`, with the failure
 * code as reason. In every other status the environment is left as it is, because the state table has no edge
 * to `needs_intervention` there (owner decision, pack gap).
 */
async function endReconcile(tx: TxDb, svc: TransitionService, op: OperationRow): Promise<void> {
  if (op.type !== 'reconcile' || op.status !== 'failed' || op.environmentId === null) return;
  const org = tx.forOrg(op.organizationId);
  const env = await org.environments.lock(op.environmentId);
  if (env === null) return;
  if (env.status !== 'provisioning' && env.status !== 'updating' && env.status !== 'deleting') return;
  const code = op.failureCode ?? 'INTERNAL_WORKER_ERROR';
  await svc.environment(tx, {
    organizationId: op.organizationId,
    environmentId: env.id,
    to: 'needs_intervention',
    patch: { needsInterventionReason: code },
    event: { operationId: op.id, reason: code, correlationId: op.correlationId, causationId: op.id },
  });
}

/**
 * Takes the environment mutex for a `destroy` operation. An environment that is not yet `deleting` moves there
 * first (`pending`, `ready`, `degraded`, `failed` and, for a forced destroy, `needs_intervention` allow it), and
 * the stale `needs_intervention` reason is cleared. Returns the new operation's id.
 */
export async function claimDestroy(
  tx: TxDb,
  svc: TransitionService,
  env: EnvironmentRow,
  input: {
    requestedBy: string;
    reason: string | null;
    correlationId: string | null;
    causationId: string | null;
  },
): Promise<string> {
  const trace = { correlationId: input.correlationId, causationId: input.causationId };
  if (env.status !== 'deleting') {
    await svc.environment(tx, {
      organizationId: env.organizationId,
      environmentId: env.id,
      to: 'deleting',
      patch: { needsInterventionReason: null },
      event: { reason: input.reason, ...trace },
    });
  }
  const { operationId } = await svc.claimEnvironmentMutex(tx, {
    organizationId: env.organizationId,
    environmentId: env.id,
    operation: {
      type: 'destroy',
      requestedBy: input.requestedBy,
      reason: input.reason,
      correlationId: input.correlationId,
      causationId: input.causationId,
    },
  });
  return operationId;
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
  await endPreparingPlan(tx, svc, op);
  await endApplyingEntities(tx, svc, op);
  await endReconcile(tx, svc, op);
  if (op.environmentId === null) return;
  const org = tx.forOrg(op.organizationId);
  const env = await org.environments.get(op.environmentId);
  if (env === null) return;

  // An apply or destroy with an unknown outcome is resolved by reconcile first, whatever else is pending: the
  // environment is still `provisioning`, `updating` or `deleting`, and only the observation tells what is true.
  // A delete intent is served after the reconcile ends (STATE_MACHINES section 6, extended to destroy by CF-054).
  if (op.status === 'outcome_unknown' && (op.type === 'apply' || op.type === 'destroy')) {
    if (env.activeOperationId === null) {
      await svc.claimEnvironmentMutex(tx, {
        organizationId: env.organizationId,
        environmentId: env.id,
        operation: {
          type: 'reconcile',
          requestedBy: SYSTEM_INTENT,
          reason: op.type === 'apply' ? 'outcome_unknown_apply' : 'outcome_unknown_destroy',
          planId: op.type === 'apply' ? op.planId : null,
          correlationId: op.correlationId,
          causationId: op.id,
        },
      });
    }
    return;
  }

  // A reconcile that found a destroy unfinished (and fewer than two re-destroys so far) asks for a new destroy.
  if (
    op.type === 'reconcile' &&
    op.status === 'succeeded' &&
    (op.result as { newOperation?: unknown } | null)?.newOperation === 'destroy' &&
    env.status === 'deleting' &&
    env.activeOperationId === null
  ) {
    await claimDestroy(tx, svc, env, {
      requestedBy: env.deleteRequestedBy ?? SYSTEM_INTENT,
      reason: env.deleteReason,
      correlationId: op.correlationId,
      causationId: op.id,
    });
    return;
  }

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
      await claimDestroy(tx, svc, env, {
        requestedBy: env.deleteRequestedBy ?? SYSTEM_INTENT,
        reason: env.deleteReason,
        correlationId: op.correlationId,
        causationId: op.id,
      });
    }
    return;
  }
}
