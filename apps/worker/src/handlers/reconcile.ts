import { classifyObservation, decideReconcile } from '@cloudforge/application';
import type { Observation, ReconcileDecision, ReconcileReason } from '@cloudforge/application';
import type { Candidate, PlanDocument } from '@cloudforge/compiler';
import { TargetConfigSchema } from '@cloudforge/contracts';
import type { FailureCode } from '@cloudforge/contracts';
import { AppError, sanitizeText } from '@cloudforge/core';
import type { EnvironmentRow, PlanRow, TxDb } from '@cloudforge/db';
import { AdapterError } from '@cloudforge/provisioner';
import type { AdapterContext, ProvisionerAdapter, ProvisionerTarget } from '@cloudforge/provisioner';
import type { HandlerContext, HandlerOutcome, OperationHandler } from '../consumer/context.js';
import { healthTimeoutSeconds } from './apply.js';
import { finalizeApplied, finalizeDestroyed, observedInputs } from './finalize.js';

/** What a reconcile stores as its operation result. */
export type ReconcileResult = {
  environmentId: string;
  reason: ReconcileReason;
  classification: Observation['classification'];
  healthy: boolean | null;
  orphans: number;
  env: ReconcileDecision['env'];
  plan: ReconcileDecision['plan'];
  newOperation: ReconcileDecision['newOperation'];
};

/** One health check for periodic and admin reconciles (an unknown apply polls as long as an apply would). */
const SINGLE_CHECK_SECONDS = 10;

const REASONS: readonly ReconcileReason[] = [
  'outcome_unknown_apply',
  'outcome_unknown_destroy',
  'periodic',
  'admin',
];

const failed = (code: FailureCode, message: string): HandlerOutcome => ({ kind: 'failed', code, message });

/**
 * The reconcile operation (QUEUE_AND_WORKER section 5.5). Phases: `observe`, `compare`, `verify_health` (only for
 * a consistent observation) and `finalize`. It never changes the provider: it observes, checks health and then
 * decides with {@link decideReconcile}. The decision is applied in the `commit` hook, in the transaction that
 * ends the operation.
 *
 * A plan that is still `applying` is resolved like an unknown apply, whatever the reason (a stuck plan). The
 * expected resources come from that plan, else from the last applied plan, else there are none. For an unknown
 * destroy, nothing owned by the environment may be left.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#55-reconcile
 */
export const reconcileHandler: OperationHandler = async (ctx) => {
  const { operation: op } = ctx;
  const environmentId = op.environmentId;
  if (environmentId === null) {
    return failed('INTERNAL_WORKER_ERROR', 'The reconcile operation has no environment.');
  }
  const orgId = op.organizationId;
  const transitions = ctx.services.transitions;
  const trace = { correlationId: op.correlationId, causationId: op.id };

  const stop = (): HandlerOutcome | null => {
    if (ctx.isCancelRequested()) return { kind: 'cancelled' };
    if (ctx.isShuttingDown()) return { kind: 'interrupted' };
    return null;
  };
  let early = stop();
  if (early !== null) return early;

  const env = await ctx.repos.environments.get(environmentId);
  const targetRow = env === null ? null : await ctx.repos.targets.get(env.targetId);
  const config = TargetConfigSchema.safeParse(targetRow?.config);
  if (env === null || targetRow === null || !config.success) {
    return failed('INTERNAL_WORKER_ERROR', 'The environment or its target is not available.');
  }
  const target: ProvisionerTarget = {
    id: targetRow.id,
    name: targetRow.name,
    kind: targetRow.kind,
    config: config.data,
    enabled: targetRow.enabled,
    liveEnabled: targetRow.liveEnabled,
  };
  const adapter: ProvisionerAdapter = ctx.adapters[target.kind];

  // The plan this reconcile is about: the one still applying, else the last applied one.
  const applying = await findApplyingPlan(ctx, env, op.planId);
  const lastApplied =
    env.lastAppliedPlanId === null ? null : await ctx.repos.plans.get(env.lastAppliedPlanId);
  const plan: PlanRow | null = applying ?? lastApplied;
  const candidate: Candidate | null = (plan?.document as PlanDocument | undefined)?.selected ?? null;

  const stored = REASONS.find((r) => r === op.reason) ?? 'admin';
  const reason: ReconcileReason =
    stored === 'outcome_unknown_destroy'
      ? stored
      : applying !== null
        ? 'outcome_unknown_apply'
        : stored === 'outcome_unknown_apply'
          ? 'admin'
          : stored;
  const forDestroy = reason === 'outcome_unknown_destroy';

  const log = (level: Parameters<HandlerContext['log']>[0], message: string): Promise<void> =>
    ctx.log(level, sanitizeText(message));
  const adapterContext = (signal: AbortSignal): AdapterContext => ({
    organizationId: orgId,
    environmentId,
    operationId: op.id,
    attempt: ctx.attempt,
    signal,
    isCancelRequested: () => ctx.isCancelRequested(),
    log,
    clock: ctx.clock,
    dataDir: ctx.settings.dataDir,
  });
  /** A failed observation or check is retryable; exhaustion is handled when the operation ends. */
  const unavailable = (err: unknown): HandlerOutcome => {
    if (!(err instanceof AdapterError)) throw err;
    const code: FailureCode = err.code === 'PROVIDER_THROTTLED' ? 'PROVIDER_THROTTLED' : 'TARGET_UNAVAILABLE';
    return failed(code, sanitizeText(err.message));
  };

  await ctx.setPhase('observe');
  let observed: Awaited<ReturnType<ProvisionerAdapter['observe']>>;
  try {
    observed = await adapter.observe(
      {
        target,
        mode: 'environment',
        environmentId,
        expected: forDestroy ? [] : (candidate?.ir.resources ?? []),
      },
      adapterContext(ctx.signal),
    );
  } catch (err) {
    return unavailable(err);
  }
  early = stop();
  if (early !== null) return early;

  await ctx.setPhase('compare');
  const { classification, orphans } = classifyObservation({
    environmentId,
    expected: forDestroy ? [] : (candidate?.ir.resources ?? []).map((r) => r.address),
    observed: observed.resources,
    orphansCountAsPresent: forDestroy,
  });
  if (orphans.length > 0) {
    // Reported only: an owned resource the plan does not know. Nothing is changed.
    await log('warn', `Reconcile found ${String(orphans.length)} owned resources outside the expected plan.`);
  }

  await ctx.setPhase('verify_health');
  let healthy: boolean | null = null;
  if (classification === 'consistent' && candidate !== null && !forDestroy) {
    const seconds =
      reason === 'outcome_unknown_apply'
        ? healthTimeoutSeconds(
            (await ctx.repos.specRevisions.get(plan?.specRevisionId ?? ''))?.normalized,
            target.kind,
          )
        : SINGLE_CHECK_SECONDS;
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(seconds * 1000)]);
    try {
      const health = await adapter.verifyHealth(
        { target, candidate, endpoints: observed.endpoints, timeoutSeconds: seconds },
        adapterContext(signal),
      );
      healthy = health.healthy;
    } catch (err) {
      // A check that ran out of time is an unhealthy result, not an error.
      if (signal.aborted && !ctx.signal.aborted && !ctx.isCancelRequested()) healthy = false;
      else return unavailable(err);
    }
  }
  early = stop();
  if (early !== null) return early;

  await ctx.setPhase('finalize');
  const reDestroyCount = forDestroy
    ? Math.max(
        0,
        (await ctx.repos.operations.countByEnvironment(environmentId, 'destroy', 'outcome_unknown')) - 1,
      )
    : 0;
  const decide = (row: EnvironmentRow): ReconcileDecision =>
    decideReconcile({
      reason,
      observation: { classification, orphans, healthy, error: null },
      envStatus: row.status,
      consecutiveHealthFailures: row.consecutiveHealthFailures,
      deleteIntent: row.deleteRequestedAt !== null,
      reDestroyCount,
    });
  const decision = decide(env);
  const result: ReconcileResult = {
    environmentId,
    reason,
    classification,
    healthy,
    orphans: orphans.length,
    env: decision.env,
    plan: decision.plan,
    newOperation: decision.newOperation,
  };

  /** Applies the decision in the transaction that ends the operation. */
  const commit = async (tx: TxDb): Promise<void> => {
    const org = tx.forOrg(orgId);
    // Lock order: environment, then plan.
    const row = await org.environments.lock(environmentId);
    if (row === null) throw new AppError('INTERNAL', 'The environment no longer exists.');
    const again = decide(row);
    if (
      again.env !== decision.env ||
      again.plan !== decision.plan ||
      again.newOperation !== decision.newOperation
    ) {
      throw new AppError('INTERNAL', 'The environment changed while it was reconciled; nothing was decided.');
    }
    const eventTrace = { operationId: op.id, ...trace };
    const code: FailureCode = healthy === false ? 'HEALTH_CHECK_FAILED' : 'TF_STATE_MISMATCH';

    if (decision.env === 'deleted') {
      await finalizeDestroyed(tx, transitions, {
        organizationId: orgId,
        environmentId,
        operationId: op.id,
        trace,
        observedAt: ctx.clock.now(),
      });
      return;
    }

    const stuck = applying === null ? null : await org.plans.lock(applying.id);
    if (decision.plan === 'applied' && stuck?.status === 'applying' && decision.env === 'ready') {
      await finalizeApplied(tx, transitions, {
        organizationId: orgId,
        environmentId,
        planId: stuck.id,
        operationId: op.id,
        trace,
        resources: observedInputs(candidate, observed),
        endpoints: observed.endpoints,
        observedAt: ctx.clock.now(),
      });
      return;
    }
    if (decision.plan !== 'unchanged' && stuck?.status === 'applying') {
      await transitions.plan(tx, {
        organizationId: orgId,
        planId: stuck.id,
        to: decision.plan,
        reason: code,
        trace,
      });
    }
    if (decision.env === 'failed') {
      await transitions.environment(tx, {
        organizationId: orgId,
        environmentId,
        to: 'failed',
        patch: {
          consecutiveHealthFailures: decision.consecutiveHealthFailures,
          needsInterventionReason: null,
        },
        event: { ...eventTrace, failureCode: code },
      });
    } else if (decision.env === 'needs_intervention') {
      await transitions.environment(tx, {
        organizationId: orgId,
        environmentId,
        to: 'needs_intervention',
        patch: { needsInterventionReason: 'TF_OUTCOME_UNKNOWN' },
        event: { ...eventTrace, reason: 'TF_OUTCOME_UNKNOWN' },
      });
    } else if (decision.env !== 'unchanged') {
      await transitions.environment(tx, {
        organizationId: orgId,
        environmentId,
        to: decision.env,
        patch: {
          consecutiveHealthFailures: decision.consecutiveHealthFailures,
          needsInterventionReason: null,
        },
        event: { ...eventTrace, reason: reason },
      });
    } else if (decision.consecutiveHealthFailures !== row.consecutiveHealthFailures) {
      await org.environments.updateIf(
        environmentId,
        {},
        { consecutiveHealthFailures: decision.consecutiveHealthFailures },
      );
    }
  };
  return { kind: 'succeeded', result: { ...result }, commit };
};

/**
 * The plan still `applying`: the one the operation names (an unknown apply), else the environment's open plan.
 * Null when there is none.
 */
async function findApplyingPlan(
  ctx: HandlerContext,
  env: EnvironmentRow,
  planId: string | null,
): Promise<PlanRow | null> {
  for (const id of [planId, env.openPlanId]) {
    if (id === null) continue;
    const plan = await ctx.repos.plans.get(id);
    if (plan?.status === 'applying') return plan;
  }
  return null;
}
