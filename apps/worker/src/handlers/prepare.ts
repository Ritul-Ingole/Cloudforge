import {
  allowedResourceTypes,
  evaluateExecutionPolicies,
  replaceAllowedTypes,
  supportsLabelsTypes,
} from '@cloudforge/compiler';
import type { Candidate, PlanDocument } from '@cloudforge/compiler';
import { TargetConfigSchema } from '@cloudforge/contracts';
import type { ConformanceReport, FailureCode, PolicyResult } from '@cloudforge/contracts';
import { AppError, canonicalJson, newId, sha256Hex } from '@cloudforge/core';
import { AdapterError, checkConformance, computeBuildKey } from '@cloudforge/provisioner';
import type { ImageRef, PrepareOutput, ProvisionerTarget } from '@cloudforge/provisioner';
import type { TxDb } from '@cloudforge/db';
import type { HandlerContext, HandlerOutcome, OperationHandler } from '../consumer/context.js';

const failed = (code: FailureCode, message: string): HandlerOutcome => ({ kind: 'failed', code, message });

/** A stop request seen at a phase boundary, or null to go on. Cancel wins over shutdown. */
function stopRequested(ctx: HandlerContext): HandlerOutcome | null {
  if (ctx.isCancelRequested()) return { kind: 'cancelled' };
  if (ctx.isShuttingDown()) return { kind: 'interrupted' };
  return null;
}

/** How often a running adapter call looks for a cancel or shutdown request (real time). */
const STOP_POLL_MS = 25;

/**
 * An abort signal that fires on lease loss, forced shutdown, a cancel request or a shutdown request. The
 * adapter call is one long step, so the handler polls for the requests the heartbeat reports.
 */
function stopSignal(ctx: HandlerContext): { signal: AbortSignal; release(): void } {
  const abort = new AbortController();
  const onParent = (): void => {
    abort.abort(ctx.signal.reason);
  };
  if (ctx.signal.aborted) onParent();
  ctx.signal.addEventListener('abort', onParent, { once: true });
  const timer = setInterval(() => {
    if (ctx.isCancelRequested() || ctx.isShuttingDown()) abort.abort(new Error('stop requested'));
  }, STOP_POLL_MS);
  return {
    signal: abort.signal,
    release() {
      clearInterval(timer);
      ctx.signal.removeEventListener('abort', onParent);
    },
  };
}

type Need = { component: string; kind: 'container' | 'postgres'; buildConfigDigest: string };

/**
 * The images a candidate needs, sorted by component. This repeats how the simulated adapter picks its
 * images and its build configuration digest (`sha256(canonicalJson({ kind, inputs }))`); the adapter and
 * this function must give the same build key, or no image is ever reused. `assertSameKeys` checks it on
 * every prepare.
 *
 * shortcut: the real build configuration digest of BUILD_MODEL section 2 (context, Dockerfile, seed, base
 * image) arrives with the local_docker adapter (CF-065); until then only the simulated target runs.
 */
function imageNeeds(candidate: Candidate): Need[] {
  return candidate.ir.moduleInstances
    .flatMap((m) =>
      m.component === null
        ? []
        : [
            {
              component: m.component,
              kind: m.moduleId.includes('postgres') ? ('postgres' as const) : ('container' as const),
              buildConfigDigest: sha256Hex(
                canonicalJson({
                  kind: m.moduleId.includes('postgres') ? 'postgres' : 'container',
                  inputs: m.inputs,
                }),
              ),
            },
          ],
    )
    .sort((a, b) => (a.component < b.component ? -1 : a.component > b.component ? 1 : 0));
}

function assertSameKeys(expected: Map<string, string>, output: PrepareOutput): void {
  for (const image of output.images) {
    if (expected.get(image.component) !== image.buildKey) {
      throw new AppError(
        'INTERNAL',
        `The adapter built ${image.component} under another build key than the worker computed.`,
      );
    }
  }
}

/** Why an execution plan is rejected: the failure code, or null when it is accepted. */
function rejectionOf(conformance: ConformanceReport, policy: PolicyResult[]): FailureCode | null {
  if (!conformance.conforming) return 'PLAN_NONCONFORMING';
  if (policy.some((p) => p.outcome === 'deny')) return 'POLICY_DENIED_EXECUTION';
  return null;
}

const providersOf = (kind: ProvisionerTarget['kind']): string[] =>
  kind === 'local_docker' ? ['docker'] : kind === 'aws' ? ['aws'] : [];

/**
 * The `prepare` operation (QUEUE_AND_WORKER section 5.2). Phases: `fetch_source`, `build`, `generate`, `plan`,
 * `check`, `store`. The adapter has one `prepare` call, which does the build, generate and plan steps; the
 * handler records `generate` and `plan` when it returns. The `store` step runs in the `commit` hook of the
 * outcome, in the same transaction that ends the operation.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#52-prepare
 */
export const prepareHandler: OperationHandler = async (ctx) => {
  const { operation: op } = ctx;
  const { planId, environmentId } = op;
  if (planId === null || environmentId === null) {
    return failed('INTERNAL_WORKER_ERROR', 'The prepare operation has no plan or environment.');
  }
  const orgId = op.organizationId;
  const trace = { correlationId: op.correlationId, causationId: op.id };

  let early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('fetch_source');

  const plan = await ctx.repos.plans.get(planId);
  if (plan === null) return failed('INTERNAL_WORKER_ERROR', 'The plan no longer exists.');
  if (plan.status !== 'preparing') {
    await ctx.log('info', `The plan is ${plan.status}, not preparing: stopping (superseded).`);
    return { kind: 'cancelled' };
  }
  const doc = plan.document as PlanDocument;
  const candidate = doc.selected;
  const targetRow = await ctx.repos.targets.get(doc.inputs.targetId);
  const environment = await ctx.repos.environments.get(environmentId);
  const project = environment === null ? null : await ctx.repos.projects.get(environment.projectId);
  const repo = project === null ? null : await ctx.repos.repositories.get(project.repositoryId);
  const config = TargetConfigSchema.safeParse(targetRow?.config);
  if (targetRow === null || environment === null || repo === null || !config.success) {
    return failed('INTERNAL_WORKER_ERROR', 'The target, environment or repository is not available.');
  }
  const target: ProvisionerTarget = {
    id: targetRow.id,
    name: targetRow.name,
    kind: targetRow.kind,
    config: config.data,
    enabled: targetRow.enabled,
    liveEnabled: targetRow.liveEnabled,
  };
  const adapter = ctx.adapters[target.kind];
  const action = doc.inputs.action;

  const needs = imageNeeds(candidate);
  if (needs.length > 0 && !repo.trustedForBuild) {
    return failed('TRUSTED_REPOSITORY_REQUIRED', 'Builds need a repository that an owner marked as trusted.');
  }
  // shortcut: nothing is materialized yet. The simulated target builds nothing from files; the snapshot
  // directory `${dataDir}/sources/<org>/<repo>/<commit>/` is created by the local_docker adapter task (CF-065).
  const source = {
    dir: null,
    commitSha: plan.commitSha,
    repositoryId: repo.id,
    trustedForBuild: repo.trustedForBuild,
  };

  early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('build');
  const keys = new Map<string, string>();
  const existingImages: ImageRef[] = [];
  for (const need of needs) {
    early = stopRequested(ctx);
    if (early !== null) return early;
    const buildKey = computeBuildKey({
      targetId: target.id,
      repositoryId: repo.id,
      commitSha: plan.commitSha,
      component: need.component,
      buildConfigDigest: need.buildConfigDigest,
    });
    keys.set(need.component, buildKey);
    const artifact = await ctx.repos.artifacts.getByBuildKey(buildKey);
    if (artifact === null) continue;
    const ref: ImageRef = {
      component: need.component,
      kind: need.kind,
      buildKey,
      ref: artifact.uri,
      digest: artifact.digest,
    };
    if (await adapter.imageExists(ref, target)) existingImages.push(ref);
  }

  const stop = stopSignal(ctx);
  let output: PrepareOutput;
  try {
    output = await adapter.prepare(
      { target, candidate, planId, action, source, existingImages },
      {
        organizationId: orgId,
        environmentId,
        operationId: op.id,
        attempt: ctx.attempt,
        signal: stop.signal,
        isCancelRequested: () => ctx.isCancelRequested(),
        log: (level, message) => ctx.log(level, message),
        clock: ctx.clock,
        dataDir: ctx.settings.dataDir,
      },
    );
  } catch (err) {
    // Our own stop signal fired (and the lease is fine): report the request, not the abort error.
    const stopped = stop.signal.aborted && !ctx.signal.aborted ? stopRequested(ctx) : null;
    if (stopped !== null) return stopped;
    if (err instanceof AdapterError) return failed(err.code, err.message);
    if (err instanceof AppError && err.code === 'TARGET_UNAVAILABLE') return failed(err.code, err.message);
    throw err;
  } finally {
    stop.release();
  }
  assertSameKeys(keys, output);
  for (const image of output.images) {
    await ctx.log(
      'info',
      `${image.component}: ${image.reused ? 'reused' : 'built'} ${image.digest.slice(0, 19)}`,
    );
    if (image.reused) continue;
    await ctx.repos.artifacts.upsertImage({
      buildKey: image.buildKey,
      uri: image.ref,
      digest: image.digest,
      environmentId,
      planId,
      metadata: { component: image.component, kind: image.kind, commitSha: plan.commitSha },
    });
  }

  for (const phase of ['generate', 'plan'] as const) {
    early = stopRequested(ctx);
    if (early !== null) return early;
    await ctx.setPhase(phase);
  }

  early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('check');
  const conformance = checkConformance(output.summary, candidate.ir, action);
  const policy = evaluateExecutionPolicies({
    kind: target.kind,
    action,
    summary: output.summary,
    conformance,
    ir: candidate.ir,
    environmentId,
    targetConfig: target.config,
    specRegion: doc.inputs.region,
    allowedResourceTypes: allowedResourceTypes(target.kind),
    replaceAllowedTypes: replaceAllowedTypes(target.kind),
    supportsLabelsTypes: supportsLabelsTypes(target.kind),
    expectedLabels: candidate.ir.labels,
    providerConfigKeys: providersOf(target.kind),
  });
  const rejection = rejectionOf(conformance, policy);

  early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('store');
  // A newer plan may have taken this one's place while it was preparing: store nothing.
  const current = await ctx.repos.plans.get(planId);
  if (current?.status !== 'preparing') {
    await ctx.log('info', `The plan became ${current?.status ?? 'missing'} while preparing: superseded.`);
    return { kind: 'cancelled' };
  }

  const existing = await ctx.repos.executionPlans.getByOperation(op.id);
  const executionPlanId = existing?.id ?? newId();
  const expiresAt = new Date(ctx.clock.now().getTime() + ctx.settings.planExecutionTtlHours * 3_600_000);
  const accepted = rejection === null;

  /** The `store` transaction: the execution plan row, the plan move and its events. */
  const store = async (tx: TxDb): Promise<void> => {
    const org = tx.forOrg(orgId);
    // Lock order: environment, then plan. The plan must still be `preparing`; if not, this throws and the
    // whole outcome rolls back, so the next attempt takes the superseded path above.
    await org.environments.lock(environmentId);
    const locked = await org.plans.lock(planId);
    if (locked?.status !== 'preparing') {
      throw new AppError('INTERNAL', 'The plan is no longer preparing; nothing was stored.');
    }
    const { row } = await org.executionPlans.insertOnce({
      id: executionPlanId,
      planId,
      operationId: op.id,
      status: accepted ? 'accepted' : 'rejected',
      targetKind: target.kind,
      executionPlanDigest: output.executionPlanDigest,
      artifactId: null,
      changeSummary: output.summary,
      conformance,
      policyResult: policy,
      imageDigests: output.summary.imageDigests,
      expiresAt,
    });
    await ctx.services.transitions.plan(tx, {
      organizationId: orgId,
      planId,
      to: accepted ? 'awaiting_approval' : 'failed',
      ...(accepted ? {} : { reason: rejection }),
      patch: { executionPlanId: row.id },
      trace,
    });
  };

  if (rejection !== null) {
    const denied = policy.filter((p) => p.outcome === 'deny').map((p) => p.ruleId);
    return {
      kind: 'failed',
      code: rejection,
      message:
        rejection === 'PLAN_NONCONFORMING'
          ? 'The plan the target would run does not match the compiled plan.'
          : `The plan breaks execution rules: ${denied.join(', ')}.`,
      commit: store,
    };
  }
  const counts = output.summary.counts;
  return {
    kind: 'succeeded',
    result: {
      executionPlanId,
      executionPlanDigest: output.executionPlanDigest,
      status: 'accepted',
      changeCounts: {
        create: counts.create,
        update: counts.update,
        replace: counts.replace,
        delete: counts.delete,
        noop: counts.noop,
      },
    },
    commit: store,
  };
};
