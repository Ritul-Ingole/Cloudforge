import {
  allowedResourceTypes,
  evaluateExecutionPolicies,
  replaceAllowedTypes,
  supportsLabelsTypes,
} from '@cloudforge/compiler';
import type { Candidate, PlanDocument } from '@cloudforge/compiler';
import { TargetConfigSchema } from '@cloudforge/contracts';
import type { ConformanceReport, FailureCode, PolicyResult } from '@cloudforge/contracts';
import { AppError, canonicalJson, newId, sanitizeText, sha256Hex } from '@cloudforge/core';
import type { RepositoryRow } from '@cloudforge/db';
import {
  AdapterError,
  checkConformance,
  computeBuildKey,
  postgresDockerfile,
  SEED_MAX_BYTES,
} from '@cloudforge/provisioner';
import type {
  BuildSpec,
  ImageRef,
  PrepareOutput,
  ProvisionerTarget,
  SecretMaterial,
} from '@cloudforge/provisioner';
import type { TxDb } from '@cloudforge/db';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HandlerContext, HandlerOutcome, OperationHandler } from '../consumer/context.js';
import { POSTGRES_BASE_IMAGE } from '../deps.js';

const failed = (code: FailureCode, message: string): HandlerOutcome => ({ kind: 'failed', code, message });

/** A stop request seen at a phase boundary, or null to go on. Cancel wins over shutdown. */
function stopRequested(ctx: HandlerContext): HandlerOutcome | null {
  if (ctx.isCancelRequested()) return { kind: 'cancelled' };
  if (ctx.isShuttingDown()) return { kind: 'interrupted' };
  return null;
}

/** Removes known secret values from a message before it is stored (the same rule the apply handler uses). */
function maskSecrets(text: string, secrets: SecretMaterial): string {
  return sanitizeText(text, { knownSecrets: secrets.kind === 'values' ? Object.values(secrets.values) : [] });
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
 * This is the simulated target's digest only. local_docker uses `localNeeds`, which follows BUILD_MODEL section 2.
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

/** One component of the spec that local_docker builds: a container with `build`, or a Postgres database. */
type LocalNeed = {
  component: string;
  kind: 'container' | 'postgres';
  buildConfigDigest: string;
  context: string | null;
  dockerfile: string;
  /** The seed SQL path in the repository, or null. */
  seedSqlFile: string | null;
  /** The seed SQL text read from the snapshot, or null. */
  seedText: string | null;
};

type SpecComponent = {
  name: string;
  build: { context: string; dockerfile: string } | null;
  postgres: { seedSqlFile: string | null } | null;
};

/** `sha256:<hex>` of the pinned Postgres base image: the `basePostgresDigest` of BUILD_MODEL section 2. */
const BASE_DIGEST = POSTGRES_BASE_IMAGE.slice(POSTGRES_BASE_IMAGE.indexOf('@') + 1);

/** A relative path from the spec that cannot leave the snapshot. Spec paths are normalized, so `..` is refused. */
const safeRelative = (p: string): boolean => !path.isAbsolute(p) && !p.split('/').includes('..');

/**
 * The directory of one repository snapshot: `${dataDir}/sources/<org>/<repo>/<commit>/`. A snapshot already on disk
 * is reused when its tree digest matches the source's; otherwise the source is materialized again into a temporary
 * directory that then replaces it. The digest sits next to the snapshot, not inside it.
 */
async function materializeSnapshot(
  ctx: HandlerContext,
  orgId: string,
  repo: RepositoryRow,
  commitSha: string,
): Promise<string> {
  const base = path.join(ctx.settings.dataDir, 'sources', orgId, repo.id);
  const finalDir = path.join(base, commitSha);
  const markerFile = path.join(base, `${commitSha}.tree-digest`);
  const tmp = path.join(ctx.settings.dataDir, 'sources', `tmp-${newId()}`);
  await mkdir(base, { recursive: true });
  const source = await ctx.sources(repo);
  const info = await source.materialize(commitSha, tmp);
  const known = await readFile(markerFile, 'utf8').catch(() => null);
  if (known === info.treeDigest && (await stat(finalDir).catch(() => null)) !== null) {
    await rm(tmp, { recursive: true, force: true });
    return finalDir;
  }
  await rm(finalDir, { recursive: true, force: true });
  await rename(tmp, finalDir);
  await writeFile(markerFile, `${info.treeDigest}\n`, { mode: 0o600 });
  return finalDir;
}

/** The build needs of a local_docker plan, from the spec revision (BUILD_MODEL sections 1 and 2). */
async function localNeeds(
  components: SpecComponent[],
  snapshotOf: () => Promise<string>,
): Promise<LocalNeed[]> {
  const out: LocalNeed[] = [];
  for (const c of [...components].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (c.postgres !== null) {
      let seedText: string | null = null;
      if (c.postgres.seedSqlFile !== null) {
        if (!safeRelative(c.postgres.seedSqlFile)) {
          throw new AdapterError('BUILD_FAILED', 'The seed path leaves the repository.');
        }
        const dir = await snapshotOf();
        seedText = await readSeed(path.join(dir, c.postgres.seedSqlFile), c.name);
      }
      out.push({
        component: c.name,
        kind: 'postgres',
        buildConfigDigest: sha256Hex(
          canonicalJson({
            context: null,
            // The generated Dockerfile text, so a change in the generator changes the build key.
            dockerfile: sha256Hex(postgresDockerfile(POSTGRES_BASE_IMAGE, seedText)),
            kind: 'postgres',
            seedSha256: seedText === null ? null : sha256Hex(seedText),
            basePostgresDigest: BASE_DIGEST,
          }),
        ),
        context: null,
        dockerfile: 'Dockerfile',
        seedSqlFile: c.postgres.seedSqlFile,
        seedText,
      });
    } else if (c.build !== null) {
      if (!safeRelative(c.build.context) || !safeRelative(c.build.dockerfile)) {
        throw new AdapterError('BUILD_FAILED', 'The build path leaves the repository.');
      }
      out.push({
        component: c.name,
        kind: 'container',
        buildConfigDigest: sha256Hex(
          canonicalJson({
            context: c.build.context,
            dockerfile: c.build.dockerfile,
            kind: 'container',
            seedSha256: null,
            basePostgresDigest: null,
          }),
        ),
        context: c.build.context,
        dockerfile: c.build.dockerfile,
        seedSqlFile: null,
        seedText: null,
      });
    }
  }
  return out;
}

/** Reads a seed file of at most 64 KiB. A missing or oversized file fails the prepare with a clear message. */
async function readSeed(file: string, component: string): Promise<string> {
  const size = await stat(file).then(
    (st) => st.size,
    () => null,
  );
  if (size === null)
    throw new AdapterError('BUILD_FAILED', `The seed file of "${component}" is not in the repository.`);
  if (size > SEED_MAX_BYTES) {
    throw new AdapterError('BUILD_FAILED', `The seed file of "${component}" is larger than 64 KiB.`);
  }
  return readFile(file, 'utf8');
}

/** The build key and spec of each local_docker image. */
function localSpecs(
  needs: LocalNeed[],
  ids: {
    targetId: string;
    repositoryId: string;
    commitSha: string;
    trusted: boolean;
    snapshotDir: string | null;
  },
): { keys: Map<string, string>; specs: BuildSpec[] } {
  const keys = new Map<string, string>();
  const specs: BuildSpec[] = [];
  for (const n of needs) {
    const buildKey = computeBuildKey({
      targetId: ids.targetId,
      repositoryId: ids.repositoryId,
      commitSha: ids.commitSha,
      component: n.component,
      buildConfigDigest: n.buildConfigDigest,
    });
    keys.set(n.component, buildKey);
    specs.push({
      component: n.component,
      kind: n.kind,
      buildKey,
      snapshotDir: n.kind === 'container' ? ids.snapshotDir : null,
      context: n.context,
      dockerfile: n.dockerfile,
      seedSql: n.seedText,
      trusted: ids.trusted,
      commitSha: ids.commitSha,
    });
  }
  return { keys, specs };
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

  // Targets that build from repository files: the image is built from the snapshot (local Docker, or CodeBuild on aws).
  const buildsFromFiles = target.kind === 'local_docker' || target.kind === 'aws';
  const basics = { commitSha: plan.commitSha, repositoryId: repo.id, trustedForBuild: repo.trustedForBuild };
  let source: { dir: string | null; commitSha: string; repositoryId: string; trustedForBuild: boolean };
  let rows: { component: string; kind: 'container' | 'postgres'; buildKey: string }[];
  let keys = new Map<string, string>();
  let buildSpecs: BuildSpec[] = [];
  let secrets: SecretMaterial = { kind: 'values', values: {} };

  if (buildsFromFiles) {
    const spec = (await ctx.repos.specRevisions.get(plan.specRevisionId))?.normalized as
      { components?: SpecComponent[] } | undefined;
    if (spec?.components === undefined) {
      return failed('INTERNAL_WORKER_ERROR', 'The spec revision of this plan is not available.');
    }
    // The snapshot is read at most once: container builds and seed files both come from it.
    const cache: { dir?: string } = {};
    const snapshotOf = async (): Promise<string> => {
      cache.dir ??= await materializeSnapshot(ctx, orgId, repo, plan.commitSha);
      return cache.dir;
    };
    let locals: LocalNeed[];
    try {
      locals = await localNeeds(spec.components, snapshotOf);
    } catch (err) {
      if (err instanceof AdapterError) return failed(err.code, err.message);
      throw err;
    }
    if (locals.length > 0 && !repo.trustedForBuild) {
      return failed(
        'TRUSTED_REPOSITORY_REQUIRED',
        'Builds need a repository that an owner marked as trusted.',
      );
    }
    if (locals.some((l) => l.kind === 'container')) await snapshotOf();
    const built = localSpecs(locals, {
      targetId: target.id,
      repositoryId: repo.id,
      commitSha: plan.commitSha,
      trusted: repo.trustedForBuild,
      snapshotDir: cache.dir ?? null,
    });
    keys = built.keys;
    buildSpecs = built.specs;
    rows = built.specs.map((b) => ({ component: b.component, kind: b.kind, buildKey: b.buildKey }));
    source = { dir: cache.dir ?? null, ...basics };
    early = stopRequested(ctx);
    if (early !== null) return early;
    secrets = await ctx.services.secrets.materialize({
      organizationId: orgId,
      environmentId,
      refs: candidate.ir.secretsToMaterialize,
      targetKind: target.kind,
    });
  } else {
    const needs = imageNeeds(candidate);
    if (needs.length > 0 && !repo.trustedForBuild) {
      return failed(
        'TRUSTED_REPOSITORY_REQUIRED',
        'Builds need a repository that an owner marked as trusted.',
      );
    }
    // The simulated target builds nothing from files, so no snapshot is read.
    source = { dir: null, ...basics };
    rows = needs.map((need) => {
      const buildKey = computeBuildKey({
        targetId: target.id,
        repositoryId: repo.id,
        commitSha: plan.commitSha,
        component: need.component,
        buildConfigDigest: need.buildConfigDigest,
      });
      keys.set(need.component, buildKey);
      return { component: need.component, kind: need.kind, buildKey };
    });
  }

  early = stopRequested(ctx);
  if (early !== null) return early;
  await ctx.setPhase('build');
  const existingImages: ImageRef[] = [];
  for (const row of rows) {
    early = stopRequested(ctx);
    if (early !== null) return early;
    const artifact = await ctx.repos.artifacts.getByBuildKey(row.buildKey);
    if (artifact === null) continue;
    const ref: ImageRef = {
      component: row.component,
      kind: row.kind,
      buildKey: row.buildKey,
      ref: artifact.uri,
      digest: artifact.digest,
    };
    if (await adapter.imageExists(ref, target)) existingImages.push(ref);
  }

  const stop = stopSignal(ctx);
  let output: PrepareOutput;
  try {
    output = await adapter.prepare(
      { target, candidate, planId, action, source, existingImages, secrets, buildSpecs },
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
    if (err instanceof AdapterError) return failed(err.code, maskSecrets(err.message, secrets));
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
