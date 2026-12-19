import { beginApply, rejectApply, verifyApprovalAtExecution } from '@cloudforge/application';
import type { ApplyVerification } from '@cloudforge/application';
import type { Candidate, PlanDocument } from '@cloudforge/compiler';
import { ExecutionChangeSummarySchema, TargetConfigSchema } from '@cloudforge/contracts';
import type { Endpoint, FailureCode } from '@cloudforge/contracts';
import { AppError, sanitizeText } from '@cloudforge/core';
import { fencedUpdateOperation } from '@cloudforge/db';
import type { TxDb } from '@cloudforge/db';
import { AdapterError, AdapterProcessCrash } from '@cloudforge/provisioner';
import type {
  AdapterContext,
  ObservedResource,
  ProvisionerAdapter,
  ProvisionerTarget,
} from '@cloudforge/provisioner';
import type { HandlerContext, HandlerOutcome, OperationHandler } from '../consumer/context.js';
import { phaseRank } from '../consumer/outcome.js';
import { applyLimitOf, targetSemaphore } from '../consumer/target-semaphore.js';

/** What an apply stores as its operation result. */
export type ApplyResult = { environmentId: string; endpoints: Endpoint[]; resourceCount: number };

const STOP_POLL_MS = 25;
const HEALTH_MIN_SECONDS = 60;
const HEALTH_MAX_SECONDS = 900;
const AWS_HEALTH_MIN_SECONDS = 300;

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

/** A stop request seen at a phase boundary, or null to go on. Cancel wins over shutdown. */
function stopRequested(ctx: HandlerContext): HandlerOutcome | null {
  if (ctx.isCancelRequested()) return { kind: 'cancelled' };
  if (ctx.isShuttingDown()) return { kind: 'interrupted' };
  return null;
}

/**
 * An abort signal that fires on lease loss, a cancel request, a shutdown request or, when `timeoutMs` is
 * given, after that time. `reason()` tells which one fired first.
 */
function stopSignal(ctx: HandlerContext, timeoutMs: number | null) {
  const abort = new AbortController();
  let fired: 'lease' | 'stop' | 'timeout' | null = null;
  const fire = (why: 'lease' | 'stop' | 'timeout', reason: unknown): void => {
    if (fired === null) {
      fired = why;
      abort.abort(reason);
    }
  };
  const onParent = (): void => {
    fire('lease', ctx.signal.reason);
  };
  if (ctx.signal.aborted) onParent();
  ctx.signal.addEventListener('abort', onParent, { once: true });
  const poll = setInterval(() => {
    if (ctx.isCancelRequested() || ctx.isShuttingDown()) fire('stop', new Error('stop requested'));
  }, STOP_POLL_MS);
  const timer =
    timeoutMs === null
      ? null
      : setTimeout(() => {
          fire('timeout', new Error('timed out'));
        }, timeoutMs);
  return {
    signal: abort.signal,
    reason: () => fired,
    release() {
      clearInterval(poll);
      if (timer !== null) clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onParent);
    },
  };
}

type SpecComponent = {
  healthCheck?: { kind?: string; intervalSeconds?: number; startPeriodSeconds?: number };
};

/** `min(900, max(60, startPeriod + 10 x interval))` seconds, the largest over the HTTP components (aws: at least 300). */
export function healthTimeoutSeconds(normalized: unknown, kind: ProvisionerTarget['kind']): number {
  const components = (normalized as { components?: SpecComponent[] } | null)?.components ?? [];
  let seconds = HEALTH_MIN_SECONDS;
  for (const c of components) {
    const h = c.healthCheck;
    if (h?.kind !== 'http') continue;
    const wanted = (h.startPeriodSeconds ?? 20) + 10 * (h.intervalSeconds ?? 5);
    seconds = Math.max(seconds, Math.min(HEALTH_MAX_SECONDS, wanted));
  }
  return kind === 'aws' ? Math.max(seconds, AWS_HEALTH_MIN_SECONDS) : seconds;
}

/**
 * The apply operation (QUEUE_AND_WORKER section 5.3). Phases: `verify_approval`, `provision` (the unsafe
 * phase), `verify_health`, `finalize`. A new attempt that finds an earlier attempt past `provision` resumes at
 * `verify_health` and never runs the provider mutation again. `finalize` runs in the `commit` hook of the
 * outcome, in the transaction that ends the operation.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#53-apply
 */
export const applyHandler: OperationHandler = async (ctx) => {
  const { operation: op } = ctx;
  const { planId, environmentId } = op;
  if (planId === null || environmentId === null) {
    return failed('INTERNAL_WORKER_ERROR', 'The apply operation has no plan or environment.');
  }
  const orgId = op.organizationId;
  const transitions = ctx.services.transitions;
  const trace = { correlationId: op.correlationId, causationId: op.id };
  const key = { id: op.id, organizationId: orgId, fencingToken: ctx.fencingToken };

  // Resume rule: an earlier attempt that got past the unsafe phase did the provider mutation already.
  let provisioned = false;
  for (let n = 1; n < ctx.attempt; n += 1) {
    const phase = (await ctx.repos.operationAttempts.get(op.id, n))?.phaseReached;
    if (phase != null && phaseRank('apply', phase) > phaseRank('apply', 'provision')) provisioned = true;
  }

  let early = stopRequested(ctx);
  if (early !== null) return early;

  const plan = await ctx.repos.plans.get(planId);
  const environment = await ctx.repos.environments.get(environmentId);
  const doc = plan?.document as PlanDocument | undefined;
  const targetRow = doc === undefined ? null : await ctx.repos.targets.get(doc.inputs.targetId);
  const config = TargetConfigSchema.safeParse(targetRow?.config);
  const executionPlan =
    plan?.executionPlanId == null ? null : await ctx.repos.plans.getExecutionPlan(plan.executionPlanId);
  const summary = ExecutionChangeSummarySchema.safeParse(executionPlan?.changeSummary);
  if (
    plan === null ||
    doc === undefined ||
    environment === null ||
    targetRow === null ||
    !config.success ||
    executionPlan === null ||
    !summary.success
  ) {
    return failed(
      'INTERNAL_WORKER_ERROR',
      'The plan, environment, target or execution plan is not available.',
    );
  }
  const candidate: Candidate = doc.selected;
  const target: ProvisionerTarget = {
    id: targetRow.id,
    name: targetRow.name,
    kind: targetRow.kind,
    config: config.data,
    enabled: targetRow.enabled,
    liveEnabled: targetRow.liveEnabled,
  };
  const adapter: ProvisionerAdapter = ctx.adapters[target.kind];

  /** Values that must never reach a log, an event or a result. */
  const secretValues: string[] = [];
  const mask = (text: string): string => sanitizeText(text, { knownSecrets: secretValues });
  const log = (level: Parameters<HandlerContext['log']>[0], message: string): Promise<void> =>
    ctx.log(level, mask(message));
  const adapterContext = (signal: AbortSignal, cancellable: boolean): AdapterContext => ({
    organizationId: orgId,
    environmentId,
    operationId: op.id,
    attempt: ctx.attempt,
    signal,
    isCancelRequested: () => cancellable && ctx.isCancelRequested(),
    log,
    clock: ctx.clock,
    dataDir: ctx.settings.dataDir,
  });

  /** The observed resources and endpoints, stored by the outcome transaction. */
  const observe = (signal: AbortSignal) =>
    adapter.observe(
      { target, mode: 'environment', environmentId, expected: candidate.ir.resources },
      adapterContext(signal, false),
    );
  const storeResources =
    (observed: { resources: ObservedResource[] } | null) =>
    async (tx: TxDb): Promise<void> => {
      if (observed === null) return;
      const componentOf = new Map(candidate.ir.resources.map((r) => [r.address, r.component]));
      await tx.forOrg(orgId).resources.syncObserved(
        environmentId,
        observed.resources
          .filter((r) => r.present && r.address !== null)
          .map((r) => ({
            address: r.address ?? '',
            resourceType: r.type,
            component: componentOf.get(r.address ?? '') ?? null,
            providerId: r.providerId,
            attributes: r.attributes,
          })),
        ctx.clock.now(),
      );
    };

  if (!provisioned) {
    await ctx.setPhase('verify_approval');
    const verdict = await ctx.services.withTransaction(async (tx) => {
      await fencedUpdateOperation(tx, key, {});
      const org = tx.forOrg(orgId);
      // Lock order: environment, plan, approval.
      const env = await org.environments.lock(environmentId);
      await org.plans.lock(planId);
      if (env === null) return { kind: 'missing' as const };
      if (env.deleteRequestedAt !== null) return { kind: 'delete_requested' as const };
      const result = await verifyApprovalAtExecution(tx, {
        organizationId: orgId,
        operation: op,
        now: ctx.clock.now(),
        artifactSha256: null,
        logger: ctx.logger,
      });
      if (result.ok) await beginApply(tx, transitions, op, result);
      return { kind: 'verified' as const, result };
    });
    if (verdict.kind === 'missing')
      return failed('INTERNAL_WORKER_ERROR', 'The environment no longer exists.');
    // The terminal transaction supersedes the approved plan and starts the destroy (or deletes the environment).
    if (verdict.kind === 'delete_requested') return { kind: 'cancelled' };
    const result: ApplyVerification = verdict.result;
    if (!result.ok) {
      const rejected = result;
      return failed(
        'APPROVAL_INVALID_AT_EXECUTION',
        `The approval no longer holds: ${rejected.reasons.join(', ')}.`,
        (tx) => rejectApply(tx, transitions, op, rejected, ctx.clock.now()),
      );
    }

    early = stopRequested(ctx);
    if (early !== null) return early;
    await ctx.setPhase('provision');
    const material = await ctx.services.secrets.materialize({
      organizationId: orgId,
      environmentId,
      refs: candidate.ir.secretsToMaterialize,
      targetKind: target.kind,
    });
    if (material.kind === 'values') secretValues.push(...Object.values(material.values));

    // Waiting for a slot may be stopped by a cancel or shutdown request: nothing has been mutated yet.
    const wait = stopSignal(ctx, null);
    let release: () => void;
    try {
      release = await targetSemaphore.acquire(target.id, applyLimitOf(target.config), wait.signal);
    } catch (err) {
      if (wait.reason() === 'stop') return stopRequested(ctx) ?? { kind: 'interrupted' };
      throw err;
    } finally {
      wait.release();
    }
    try {
      await adapter.apply(
        {
          target,
          candidate,
          // shortcut: the execution plan stores only imageDigests, and the simulated adapter ignores this.
          // CF-065 must derive full ImageRefs (ref, build key) for local_docker.
          images: [],
          artifact: null,
          expectedConfigDigest: summary.data.configDigest,
          secrets: material,
        },
        adapterContext(ctx.signal, false),
      );
    } catch (err) {
      if (err instanceof AdapterProcessCrash) {
        return { kind: 'outcome_unknown', code: 'TF_OUTCOME_UNKNOWN', message: mask(err.message) };
      }
      if (err instanceof AdapterError) {
        // Best effort: record what exists, so the resources show even though the apply failed.
        let observed: Awaited<ReturnType<typeof observe>> | null = null;
        if (err.code === 'TF_APPLY_FAILED') {
          try {
            observed = await observe(ctx.signal);
          } catch {
            observed = null;
          }
        }
        return failed(err.code, mask(err.message), storeResources(observed));
      }
      throw err;
    } finally {
      release();
    }
  }

  // verify_health: cancellable, and the one place a resumed attempt starts.
  early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('verify_health');
  const timeoutSeconds = healthTimeoutSeconds(
    (await ctx.repos.specRevisions.get(plan.specRevisionId))?.normalized,
    target.kind,
  );
  const probe = stopSignal(ctx, timeoutSeconds * 1000);
  let observed: Awaited<ReturnType<typeof observe>>;
  try {
    observed = await observe(probe.signal);
    const health = await adapter.verifyHealth(
      { target, candidate, endpoints: observed.endpoints, timeoutSeconds },
      adapterContext(probe.signal, true),
    );
    if (!health.healthy) {
      const bad = health.checks.filter((c) => !c.ok).map((c) => c.component);
      return failed(
        'HEALTH_CHECK_FAILED',
        mask(`Health checks failed for: ${bad.join(', ') || 'unknown'}.`),
        storeResources(observed),
      );
    }
  } catch (err) {
    const why = probe.reason();
    if (why === 'stop') return stopRequested(ctx) ?? { kind: 'interrupted' };
    if (why === 'timeout') {
      return failed('HEALTH_CHECK_FAILED', `Health checks did not pass within ${String(timeoutSeconds)} s.`);
    }
    if (err instanceof AdapterError) return failed(err.code, mask(err.message));
    throw err;
  } finally {
    probe.release();
  }

  early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('finalize');
  const final = await observe(ctx.signal);
  const result: ApplyResult = {
    environmentId,
    endpoints: final.endpoints,
    resourceCount: final.resources.filter((r) => r.present).length,
  };
  const store = storeResources(final);

  /** The `finalize` transaction. It throws, and the whole outcome rolls back, when the entities moved on. */
  const finalize = async (tx: TxDb): Promise<void> => {
    const org = tx.forOrg(orgId);
    // Lock order: environment, then plan.
    const env = await org.environments.lock(environmentId);
    const locked = await org.plans.lock(planId);
    if (env === null || locked?.status !== 'applying') {
      throw new AppError('INTERNAL', 'The plan is no longer applying; nothing was finalized.');
    }
    await store(tx);
    await transitions.plan(tx, { organizationId: orgId, planId, to: 'applied', trace });
    await transitions.environment(tx, {
      organizationId: orgId,
      environmentId,
      to: 'ready',
      patch: {
        lastAppliedPlanId: planId,
        currentCommitSha: locked.commitSha,
        endpoints: final.endpoints,
        consecutiveHealthFailures: 0,
      },
      event: { operationId: op.id, ...trace },
    });
  };
  return { kind: 'succeeded', result: { ...result }, commit: finalize };
};
