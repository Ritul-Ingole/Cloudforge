import type { TransitionService } from '@cloudforge/application';
import type { Candidate } from '@cloudforge/compiler';
import type { Endpoint } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { TenantRepositories, TxDb } from '@cloudforge/db';
import type { ObservedResource } from '@cloudforge/provisioner';

/** What `resources.syncObserved` takes. */
export type ObservedInputs = Parameters<TenantRepositories['resources']['syncObserved']>[1];

type Trace = { correlationId: string; causationId: string };

/** The present, addressed resources of an observation as rows to store, with the component of each from the IR. */
export function observedInputs(
  candidate: Candidate | null,
  observed: { resources: ObservedResource[] },
): ObservedInputs {
  const componentOf = new Map((candidate?.ir.resources ?? []).map((r) => [r.address, r.component]));
  return observed.resources
    .filter((r) => r.present && r.address !== null)
    .map((r) => ({
      address: r.address ?? '',
      resourceType: r.type,
      component: componentOf.get(r.address ?? '') ?? null,
      providerId: r.providerId,
      attributes: r.attributes,
    }));
}

/**
 * The `finalize` transaction of a successful apply, shared by the apply handler and by reconcile (which
 * resolves an unknown apply the same way): resources stored from the observation, the plan `applied`, the
 * environment `ready` with its endpoints and last applied plan. Throws, and the whole outcome rolls back, when
 * the plan is no longer `applying` or the environment is gone.
 */
export async function finalizeApplied(
  tx: TxDb,
  transitions: TransitionService,
  input: {
    organizationId: string;
    environmentId: string;
    planId: string;
    operationId: string;
    trace: Trace;
    resources: ObservedInputs;
    endpoints: Endpoint[];
    observedAt: Date;
  },
): Promise<void> {
  const org = tx.forOrg(input.organizationId);
  // Lock order: environment, then plan.
  const env = await org.environments.lock(input.environmentId);
  const locked = await org.plans.lock(input.planId);
  if (env === null || locked?.status !== 'applying') {
    throw new AppError('INTERNAL', 'The plan is no longer applying; nothing was finalized.');
  }
  await org.resources.syncObserved(input.environmentId, input.resources, input.observedAt);
  await transitions.plan(tx, {
    organizationId: input.organizationId,
    planId: input.planId,
    to: 'applied',
    trace: input.trace,
  });
  await transitions.environment(tx, {
    organizationId: input.organizationId,
    environmentId: input.environmentId,
    to: 'ready',
    patch: {
      lastAppliedPlanId: input.planId,
      currentCommitSha: locked.commitSha,
      endpoints: input.endpoints,
      consecutiveHealthFailures: 0,
      needsInterventionReason: null,
    },
    event: { operationId: input.operationId, ...input.trace },
  });
}

/** Plan statuses that a finished destroy supersedes (STATE_MACHINES section 2, `open_plan_id`). */
const OPEN_PLAN_STATUSES = ['compiled', 'preparing', 'awaiting_approval', 'approved'];

/**
 * The `finalize` transaction of a destroy (QUEUE_AND_WORKER section 5.4), shared by the destroy handler and by
 * reconcile (which resolves an unknown destroy): resources `absent`, environment-scoped secrets removed, an
 * open plan superseded, the environment `deleted`. Throws when the environment is not `deleting`.
 */
export async function finalizeDestroyed(
  tx: TxDb,
  transitions: TransitionService,
  input: {
    organizationId: string;
    environmentId: string;
    operationId: string;
    trace: Trace;
    observedAt: Date;
  },
): Promise<void> {
  const org = tx.forOrg(input.organizationId);
  // Lock order: environment, then plan.
  const row = await org.environments.lock(input.environmentId);
  if (row === null || row.status !== 'deleting') {
    throw new AppError('INTERNAL', 'The environment is no longer being deleted; nothing was finalized.');
  }
  await org.resources.markAllAbsent(input.environmentId, input.observedAt);
  for (const name of await org.secrets.listNames(input.environmentId)) {
    await org.secrets.delete(input.environmentId, name);
  }
  if (row.openPlanId !== null) {
    const plan = await org.plans.lock(row.openPlanId);
    if (plan !== null && OPEN_PLAN_STATUSES.includes(plan.status)) {
      await transitions.plan(tx, {
        organizationId: input.organizationId,
        planId: plan.id,
        to: 'superseded',
        reason: 'delete_requested',
        trace: input.trace,
      });
    }
  }
  await transitions.environment(tx, {
    organizationId: input.organizationId,
    environmentId: input.environmentId,
    to: 'deleted',
    event: { operationId: input.operationId, reason: 'destroyed', ...input.trace },
  });
}
