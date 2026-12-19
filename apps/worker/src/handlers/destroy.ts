import type { PlanDocument } from '@cloudforge/compiler';
import { TargetConfigSchema } from '@cloudforge/contracts';
import type { ExecutionChangeSummary, FailureCode } from '@cloudforge/contracts';
import { AppError, sanitizeText } from '@cloudforge/core';
import type { TxDb } from '@cloudforge/db';
import { AdapterError, AdapterProcessCrash } from '@cloudforge/provisioner';
import type { AdapterContext, ProvisionerAdapter, ProvisionerTarget } from '@cloudforge/provisioner';
import type { HandlerOutcome, OperationHandler } from '../consumer/context.js';
import { phaseRank } from '../consumer/outcome.js';

/** What a destroy stores as its operation result. */
export type DestroyResult = { environmentId: string; deletedResources: number };

/** Plan statuses that a finished destroy supersedes (STATE_MACHINES section 2, `open_plan_id`). */
const OPEN_PLAN_STATUSES = ['compiled', 'preparing', 'awaiting_approval', 'approved'];

/**
 * The changes that break `X-DESTROY-OWNERSHIP` (POLICY_AND_COST section 4, TERRAFORM_EXECUTION section 11): a
 * change that is not a delete, or a delete whose prior labels do not name this environment. Returns the
 * addresses of the offending changes; an empty list passes.
 */
export function foreignChanges(
  summary: Pick<ExecutionChangeSummary, 'changes'>,
  environmentId: string,
): string[] {
  return summary.changes
    .filter((c) => c.actions !== 'delete' || c.labels['cloudforge.env'] !== environmentId)
    .map((c) => c.address);
}

const failed = (
  code: FailureCode,
  message: string,
  commit?: (tx: TxDb) => Promise<void>,
): HandlerOutcome => ({
  kind: 'failed',
  code,
  message,
  ...(commit === undefined ? {} : { commit }),
});

/**
 * The destroy operation (QUEUE_AND_WORKER section 5.4). Phases: `plan_destroy`, `ownership_check`, `destroy` (the
 * unsafe phase), `verify_absent`, `finalize`. Destroy is never cancelled. A terminal failure moves the environment
 * to `needs_intervention` (the commit hook), so automation stops there. A retry that finds an earlier attempt past
 * `destroy` skips the provider mutation and resumes at `verify_absent`.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#54-destroy
 */
export const destroyHandler: OperationHandler = async (ctx) => {
  const { operation: op } = ctx;
  const environmentId = op.environmentId;
  if (environmentId === null) {
    return failed('INTERNAL_WORKER_ERROR', 'The destroy operation has no environment.');
  }
  const orgId = op.organizationId;
  const transitions = ctx.services.transitions;
  const trace = { correlationId: op.correlationId, causationId: op.id };

  // Resume rule: an earlier attempt that reached `verify_absent` already ran the mutation.
  let destroyed = false;
  for (let n = 1; n < ctx.attempt; n += 1) {
    const phase = (await ctx.repos.operationAttempts.get(op.id, n))?.phaseReached;
    if (phase != null && phaseRank('destroy', phase) >= phaseRank('destroy', 'verify_absent'))
      destroyed = true;
  }
  if (!destroyed && ctx.isShuttingDown()) return { kind: 'interrupted' };

  /** Puts the environment in `needs_intervention` in the terminal transaction. */
  const toIntervention =
    (code: FailureCode) =>
    async (tx: TxDb): Promise<void> => {
      const row = await tx.forOrg(orgId).environments.lock(environmentId);
      if (row === null || row.status !== 'deleting') return;
      await transitions.environment(tx, {
        organizationId: orgId,
        environmentId,
        to: 'needs_intervention',
        patch: { needsInterventionReason: code },
        event: { operationId: op.id, reason: code, ...trace },
      });
    };

  const env = await ctx.repos.environments.get(environmentId);
  const targetRow = env === null ? null : await ctx.repos.targets.get(env.targetId);
  const config = TargetConfigSchema.safeParse(targetRow?.config);
  if (env === null || targetRow === null || !config.success) {
    return failed(
      'INTERNAL_WORKER_ERROR',
      'The environment or its target is not available.',
      toIntervention('INTERNAL_WORKER_ERROR'),
    );
  }
  const lastPlan = env.lastAppliedPlanId === null ? null : await ctx.repos.plans.get(env.lastAppliedPlanId);
  const lastApplied = (lastPlan?.document as PlanDocument | undefined)?.selected ?? null;
  const target: ProvisionerTarget = {
    id: targetRow.id,
    name: targetRow.name,
    kind: targetRow.kind,
    config: config.data,
    enabled: targetRow.enabled,
    liveEnabled: targetRow.liveEnabled,
  };
  const adapter: ProvisionerAdapter = ctx.adapters[target.kind];
  const adapterContext = (): AdapterContext => ({
    organizationId: orgId,
    environmentId,
    operationId: op.id,
    attempt: ctx.attempt,
    signal: ctx.signal,
    isCancelRequested: () => false,
    log: (level, message) => ctx.log(level, sanitizeText(message)),
    clock: ctx.clock,
    dataDir: ctx.settings.dataDir,
  });

  /** Maps an adapter failure: a crash is an unknown outcome, a known error is a failure with its code. */
  const adapterFailure = (err: unknown, commit: boolean): HandlerOutcome => {
    if (err instanceof AdapterProcessCrash) {
      return { kind: 'outcome_unknown', code: 'TF_OUTCOME_UNKNOWN', message: sanitizeText(err.message) };
    }
    if (err instanceof AdapterError) {
      return failed(err.code, sanitizeText(err.message), commit ? toIntervention(err.code) : undefined);
    }
    throw err;
  };

  await ctx.setPhase('plan_destroy');
  let planned: Awaited<ReturnType<ProvisionerAdapter['planDestroy']>>;
  try {
    planned = await adapter.planDestroy(
      { target, environmentId, lastAppliedCandidate: lastApplied },
      adapterContext(),
    );
  } catch (err) {
    return adapterFailure(err, true);
  }

  await ctx.setPhase('ownership_check');
  const foreign = foreignChanges(planned.summary, environmentId);
  if (foreign.length > 0) {
    return failed(
      'DESTROY_OWNERSHIP_VIOLATION',
      sanitizeText(`These resources are not labelled as owned by this environment: ${foreign.join(', ')}.`),
      toIntervention('DESTROY_OWNERSHIP_VIOLATION'),
    );
  }

  if (!destroyed) {
    await ctx.setPhase('destroy');
    try {
      await adapter.destroy({ target, artifact: null, lastAppliedCandidate: lastApplied }, adapterContext());
    } catch (err) {
      return adapterFailure(err, true);
    }
  }

  await ctx.setPhase('verify_absent');
  let observed: Awaited<ReturnType<ProvisionerAdapter['observe']>>;
  try {
    observed = await adapter.observe(
      { target, mode: 'environment', environmentId, expected: [] },
      adapterContext(),
    );
  } catch (err) {
    return adapterFailure(err, true);
  }
  const stillPresent = observed.resources.filter((r) => r.present).length;
  if (stillPresent > 0) {
    return {
      kind: 'outcome_unknown',
      code: 'TF_STATE_MISMATCH',
      message: `${String(stillPresent)} resources are still present after the destroy.`,
    };
  }

  await ctx.setPhase('finalize');
  const result: DestroyResult = { environmentId, deletedResources: planned.summary.changes.length };

  /** The `finalize` transaction: resources absent, env-scoped secrets removed, open plan superseded, env deleted. */
  const finalize = async (tx: TxDb): Promise<void> => {
    const org = tx.forOrg(orgId);
    // Lock order: environment, then plan.
    const row = await org.environments.lock(environmentId);
    if (row === null || row.status !== 'deleting') {
      throw new AppError('INTERNAL', 'The environment is no longer being deleted; nothing was finalized.');
    }
    await org.resources.markAllAbsent(environmentId, ctx.clock.now());
    for (const name of await org.secrets.listNames(environmentId)) {
      await org.secrets.delete(environmentId, name);
    }
    if (row.openPlanId !== null) {
      const plan = await org.plans.lock(row.openPlanId);
      if (plan !== null && OPEN_PLAN_STATUSES.includes(plan.status)) {
        await transitions.plan(tx, {
          organizationId: orgId,
          planId: plan.id,
          to: 'superseded',
          reason: 'delete_requested',
          trace,
        });
      }
    }
    await transitions.environment(tx, {
      organizationId: orgId,
      environmentId,
      to: 'deleted',
      event: { operationId: op.id, reason: 'destroyed', ...trace },
    });
  };
  return { kind: 'succeeded', result: { ...result }, commit: finalize };
};
