import { join } from 'node:path';
import { NOOP_TELEMETRY } from '@cloudforge/core';
import { chmod, mkdtemp, readFile } from 'node:fs/promises';
import type { Candidate } from '@cloudforge/compiler';
import { createLocalDockerBuildExecutor } from '../build/local-docker.js';
import { imageLabels } from '../build/labels.js';
import { generatePostgresContext, PINNED_BASE } from '../build/postgres-image.js';
import { BuildError, type BuildExecutor, type BuildRequest } from '../build/types.js';
import { computeExecutionPlanDigest } from '../digest.js';
import { parseTerraformPlanJson } from '../terraform/plan-json.js';
import { runTerraform, type TerraformRunResult } from '../terraform/runner.js';
import type { TerraformCommand } from '../terraform/commands.js';
import type { TerraformEnv } from '../terraform/env.js';
import { summarizePlan } from '../terraform/summarize.js';
import { compareCodePoints } from '../sort.js';
import {
  AdapterError,
  AdapterProcessCrash,
  type AdapterContext,
  type ApplyInput,
  type ApplyOutput,
  type BuildSpec,
  type DestroyInput,
  type DestroyPlanInput,
  type DestroyPlanOutput,
  type HealthInput,
  type HealthOutput,
  type ImageRef,
  type LocalDockerSettings,
  type ObserveInput,
  type ObserveOutput,
  type PrepareOutput,
  type ProvisionerAdapter,
  type ProvisionerTarget,
  type SecretMaterial,
} from '../types.js';
import { checkLocalDockerAvailability } from './availability.js';
import { GenerateError, generateEmptyConfig, generateTerraformConfig, serializeConfig } from './generate.js';
import { discoverHost, observeEnvironment, removeOwned, type Owner } from './observe.js';
import { healthTargetsOf, runHealthChecks } from './health.js';
import {
  copyLock,
  copyModules,
  copyWithMode,
  hasPlanDigest,
  ensureDir,
  exists,
  layoutOf,
  makeWorkdir,
  placeholderImages,
  placeholderSecrets,
  readSidecar,
  removeDir,
  removePlan,
  savePlan,
  secretsDigest,
  secretsJsonOf,
  trackedDockerIds,
  writeConfig,
  type Layout,
  type Sidecar,
} from './workdir.js';

/**
 * The local_docker adapter (TERRAFORM_EXECUTION sections 2 to 10, BUILD_MODEL section 3). It builds the images
 * the plan needs, generates the Terraform configuration, saves the plan, applies the saved plan, and reads back
 * what exists. Every call uses its own workdir, removed in a finally block.
 *
 * Saved plans and state are per environment (`local-docker/env/<org>/<env>`). The apply and destroy handlers do
 * not pass the plan artifact, so the adapter finds the plan by environment and checks it with the sidecar.
 */

const TF_MAX_MESSAGE = 600;
const BUILD_TIMEOUT_S = 600;
/** A destroy summary names no images: the destroy config uses placeholders, not real digests. */
const EMPTY_SUMMARY_IMAGES: ImageRef[] = [];

type Files = ReturnType<typeof serializeConfig>;

type Settings = LocalDockerSettings;

export function createLocalDockerAdapter(s: Settings): ProvisionerAdapter {
  const executor: BuildExecutor = createLocalDockerBuildExecutor({
    dataDir: s.dataDir,
    logger: s.logger,
    postgresBaseImage: s.postgresBaseImage,
    home: s.home,
    path: s.path,
    ...(s.dockerHost !== null ? { dockerHost: s.dockerHost } : {}),
  });

  const requireAvailable = async (): Promise<string | null> => {
    const a = await checkLocalDockerAvailability(s);
    if (a.status === 'unavailable') throw new AdapterError('TARGET_UNAVAILABLE', a.reason ?? 'unavailable');
    return a.terraformVersion;
  };

  return {
    kind: 'local_docker',

    async checkAvailability() {
      const a = await checkLocalDockerAvailability(s);
      return { status: a.status, reason: a.reason };
    },

    async prepare(input, ctx) {
      await requireAvailable();
      assertLocal(input.candidate);
      const layout = layoutOf(s.dataDir, ctx.organizationId, ctx.environmentId);
      rejectUnsupportedInputs(input.candidate);

      const reusable = new Map(input.existingImages.map((i) => [i.buildKey, i]));
      const images: (ImageRef & { reused: boolean })[] = [];
      for (const spec of [...input.buildSpecs].sort((a, b) => compareCodePoints(a.component, b.component))) {
        const hit = reusable.get(spec.buildKey);
        if (hit !== undefined) {
          images.push({ ...hit, reused: true });
          continue;
        }
        const built = await buildOne(executor, s, layout, spec, ctx);
        images.push({ ...built, reused: false });
      }
      const refs: ImageRef[] = images.map((image) => ({
        component: image.component,
        kind: image.kind,
        buildKey: image.buildKey,
        ref: image.ref,
        digest: image.digest,
      }));

      const work = await makeWorkdir(layout);
      try {
        const files = renderConfig(input.target, input.candidate, refs, layout);
        await writeConfig(work, files.files);
        await copyModules(s.modulesDir, work);
        await copyLock(s.providerLockFile, work);
        const values = valuesOf(input.secrets);
        const env = tfEnv(s, layout, secretsJsonOf(planSecrets(input.candidate, values)));

        await terraform(s, 'init', work, env, ctx);
        await terraform(s, 'plan', work, env, ctx);
        const parsed = await showPlan(s, work, env, ctx);
        const summary = summarizePlan(parsed, files.configDigest, refs);
        const saved = await savePlan(layout, join(work, 'tfplan'), {
          kind: 'apply',
          configDigest: files.configDigest,
          secretsDigest: secretsDigest(values),
          images: refs,
        });
        return {
          images,
          configDigest: files.configDigest,
          artifact: { uri: layout.planFile, sha256: saved.planSha256, sizeBytes: saved.planBytes },
          summary,
          executionPlanDigest: computeExecutionPlanDigest('local_docker', summary),
        } satisfies PrepareOutput;
      } finally {
        await removeDir(work);
      }
    },

    async apply(input: ApplyInput, ctx: AdapterContext): Promise<ApplyOutput> {
      await requireAvailable();
      const layout = layoutOf(s.dataDir, ctx.organizationId, ctx.environmentId);
      const sidecar = await readSidecar(layout);
      if (sidecar === null || sidecar.kind !== 'apply' || !(await exists(layout.planFile))) {
        throw new AdapterError(
          'TF_PLAN_STALE',
          'There is no saved plan for this environment. Prepare the plan again.',
        );
      }
      if (sidecar.configDigest !== input.expectedConfigDigest) {
        throw new AdapterError(
          'APPROVAL_INVALID_AT_EXECUTION',
          'The saved plan is not the approved plan. Prepare and approve the plan again.',
        );
      }
      const values = valuesOf(input.secrets);
      if (secretsDigest(values) !== sidecar.secretsDigest) {
        throw new AdapterError(
          'TF_PLAN_STALE',
          'A secret changed after the plan was prepared. Prepare the plan again.',
        );
      }

      await ensureDir(layout.stateDir);
      const work = await makeWorkdir(layout);
      try {
        const files = renderConfig(input.target, input.candidate, sidecar.images, layout);
        if (files.configDigest !== sidecar.configDigest) {
          throw new AdapterError(
            'APPROVAL_INVALID_AT_EXECUTION',
            'The configuration changed since the plan was saved.',
          );
        }
        await writeConfig(work, files.files);
        await copyModules(s.modulesDir, work);
        await copyLock(s.providerLockFile, work);
        await copyWithMode(layout.planFile, join(work, 'tfplan'), 0o600);
        // TERRAFORM_EXECUTION section 4: the copy Terraform reads must be the plan that was saved.
        if (!(await hasPlanDigest(join(work, 'tfplan'), sidecar.planSha256))) {
          throw new AdapterError(
            'APPROVAL_INVALID_AT_EXECUTION',
            'The saved plan file changed after it was prepared. Prepare and approve the plan again.',
          );
        }
        const env = tfEnv(s, layout, secretsJsonOf(planSecrets(input.candidate, values)));

        await terraform(s, 'init', work, env, ctx);
        await terraform(s, 'apply-plan', work, env, ctx, 'apply');
        await restrictState(layout);
        await removePlan(layout);
        return { outputs: {} };
      } finally {
        await removeDir(work);
      }
    },

    async verifyHealth(input: HealthInput, ctx: AdapterContext): Promise<HealthOutput> {
      await requireAvailable();
      return runHealthChecks(
        s,
        healthTargetsOf(input.candidate),
        input.endpoints,
        input.timeoutSeconds,
        ctx.signal,
      );
    },

    async planDestroy(input: DestroyPlanInput, ctx: AdapterContext): Promise<DestroyPlanOutput> {
      const version = (await requireAvailable()) ?? 'unknown';
      const layout = layoutOf(s.dataDir, ctx.organizationId, ctx.environmentId);
      if (!(await exists(layout.stateFile))) {
        await removePlan(layout);
        const digest = serializeConfig(generateEmptyConfig(pathsOf(layout))).configDigest;
        return {
          empty: true,
          artifact: null,
          summary: {
            terraformVersion: version,
            providerVersions: {},
            configDigest: digest,
            counts: { create: 0, update: 0, replace: 0, delete: 0, noop: 0 },
            changes: [],
            imageDigests: {},
          },
        };
      }
      const destroy = destroyConfig(input.target, input.lastAppliedCandidate, layout);
      const work = await makeWorkdir(layout);
      try {
        await writeConfig(work, destroy.files.files);
        await copyModules(s.modulesDir, work);
        await copyLock(s.providerLockFile, work);
        const env = tfEnv(s, layout, secretsJsonOf(destroy.secrets));

        await terraform(s, 'init', work, env, ctx);
        await terraform(s, 'plan-destroy', work, env, ctx);
        const parsed = await showPlan(s, work, env, ctx);
        const summary = summarizePlan(parsed, destroy.files.configDigest, EMPTY_SUMMARY_IMAGES);
        const saved = await savePlan(layout, join(work, 'tfplan'), {
          kind: 'destroy',
          configDigest: destroy.files.configDigest,
          secretsDigest: secretsDigest(destroy.secrets),
          images: [],
        });
        const c = summary.counts;
        return {
          empty: c.create + c.update + c.replace + c.delete === 0,
          artifact: { uri: layout.planFile, sha256: saved.planSha256, sizeBytes: saved.planBytes },
          summary,
        };
      } finally {
        await removeDir(work);
      }
    },

    async destroy(input: DestroyInput, ctx: AdapterContext): Promise<void> {
      await requireAvailable();
      const layout = layoutOf(s.dataDir, ctx.organizationId, ctx.environmentId);
      const owner: Owner = { organizationId: ctx.organizationId, environmentId: ctx.environmentId };
      if (!(await exists(layout.stateFile))) {
        // No state records anything, so every object that carries this environment's labels is untracked.
        await sweepOwned(s, owner, 'container', new Set(), NOT_IN_STATE, ctx);
        await sweepOwned(s, owner, 'network', new Set(), NOT_IN_STATE, ctx);
        await removePlan(layout);
        return;
      }
      const sidecar: Sidecar | null = await readSidecar(layout);
      if (sidecar === null || sidecar.kind !== 'destroy' || !(await exists(layout.planFile))) {
        throw new AdapterError('TF_PLAN_STALE', 'There is no saved destroy plan. Plan the destroy again.');
      }
      const destroy = destroyConfig(input.target, input.lastAppliedCandidate, layout);
      if (destroy.files.configDigest !== sidecar.configDigest) {
        throw new AdapterError(
          'TF_PLAN_STALE',
          'The destroy plan no longer matches the environment. Plan it again.',
        );
      }

      const work = await makeWorkdir(layout);
      try {
        await writeConfig(work, destroy.files.files);
        await copyModules(s.modulesDir, work);
        await copyLock(s.providerLockFile, work);
        await copyWithMode(layout.planFile, join(work, 'tfplan'), 0o600);
        // Checked before the sweep, so a refused destroy removes nothing. Beyond TERRAFORM_EXECUTION section 4,
        // which names apply only.
        if (!(await hasPlanDigest(join(work, 'tfplan'), sidecar.planSha256))) {
          throw new AdapterError(
            'TF_PLAN_STALE',
            'The saved destroy plan changed after it was made. Plan the destroy again.',
          );
        }
        const env = tfEnv(s, layout, secretsJsonOf(destroy.secrets));

        // A crash can leave a container that Terraform never recorded. It would keep its network in use and the
        // destroy would time out, so containers that are not in the state go first (FR-ENV-03).
        const before = await trackedDockerIds(layout);
        if (before === null) {
          throw new AdapterError(
            'TF_DESTROY_FAILED',
            'The Terraform state cannot be read, so containers it does not record cannot be told apart. Nothing was removed.',
          );
        }
        await sweepOwned(s, owner, 'container', before, NOT_IN_STATE, ctx);

        await terraform(s, 'init', work, env, ctx);
        await terraform(s, 'apply-plan', work, env, ctx, 'destroy');

        // A network the state no longer records and the destroy therefore did not remove.
        const after = await trackedDockerIds(layout);
        if (after !== null) await sweepOwned(s, owner, 'network', after, NOT_IN_STATE, ctx);
        if (await stateIsEmpty(layout)) await removeDir(layout.stateDir);
        else await restrictState(layout);
        await removePlan(layout);
      } finally {
        await removeDir(work);
      }
    },

    async observe(input: ObserveInput, ctx: AdapterContext): Promise<ObserveOutput> {
      await requireAvailable();
      if (input.mode === 'environment') {
        return observeEnvironment(s, input.environmentId, input.expected, ctx.signal);
      }
      const resources = await discoverHost(s, ctx.signal);
      return { resources, endpoints: [] };
    },

    async imageExists(ref: ImageRef): Promise<boolean> {
      try {
        return await executor.exists(ref);
      } catch {
        // The daemon is down: prepare reports TARGET_UNAVAILABLE on its own availability check.
        return false;
      }
    },

    async removeLeftovers(input, ctx) {
      await requireAvailable();
      const owner: Owner = { organizationId: input.organizationId, environmentId: input.environmentId };
      const containers = await sweepOwned(s, owner, 'container', new Set(), NO_DATABASE_ROW, ctx);
      const networks = await sweepOwned(s, owner, 'network', new Set(), NO_DATABASE_ROW, ctx);
      await removeDir(layoutOf(s.dataDir, input.organizationId, input.environmentId).envRoot);
      return { removed: containers + networks };
    },
  };
}

const NOT_IN_STATE = 'that the Terraform state does not record';
const NO_DATABASE_ROW = 'of an environment that no database row owns';

/**
 * Removes this environment's objects of one kind that are not in `keep` (see `removeOwned`) and writes one
 * operation-log line per outcome: a count and short ids, never label values. Returns the number removed.
 */
async function sweepOwned(
  s: Settings,
  owner: Owner,
  kind: 'container' | 'network',
  keep: ReadonlySet<string>,
  why: string,
  ctx: AdapterContext,
): Promise<number> {
  const result = await removeOwned(s, kind, owner, keep, ctx.signal);
  const shortIds = (ids: string[]): string => ids.map((id) => id.slice(0, 12)).join(', ');
  if (result.removed.length > 0) {
    await ctx.log(
      'info',
      `Removed ${String(result.removed.length)} ${kind}(s) ${why}: ${shortIds(result.removed)}.`,
    );
  }
  if (result.skipped.length > 0) {
    await ctx.log(
      'warn',
      `Left ${String(result.skipped.length)} ${kind}(s) alone because their labels did not match this environment: ${shortIds(result.skipped)}.`,
    );
  }
  return result.removed.length;
}

/**
 * Runs Terraform inside a `terraform.<command>` span and records `cf_terraform_command_duration_seconds` with the exit
 * class (`0`, `1`, `2` or `timeout`). The target label is the target kind.
 *
 * @see docs/operations/OBSERVABILITY.md#2-metrics
 */
export async function runInstrumented(
  s: Settings,
  cmd: TerraformCommand,
  options: Parameters<typeof runTerraform>[1],
): Promise<TerraformRunResult> {
  const telemetry = s.telemetry ?? NOOP_TELEMETRY;
  return telemetry.withSpan(`terraform.${cmd}`, { 'cf.target': 'local_docker' }, async (span) => {
    const result = await runTerraform(cmd, options);
    const exit =
      result.interrupted === 'timeout'
        ? 'timeout'
        : result.exitCode === 0
          ? '0'
          : result.exitCode === 2
            ? '2'
            : '1';
    span.setAttribute('cf.exit', exit);
    telemetry.record('cf_terraform_command_duration_seconds', result.durationMs / 1000, {
      command: cmd,
      target: 'local_docker',
      exit,
    });
    return result;
  });
}

/** Runs one allowlisted Terraform command and maps a failure to an adapter error. */
async function terraform(
  s: Settings,
  cmd: TerraformCommand,
  work: string,
  env: TerraformEnv,
  ctx: AdapterContext,
  operation: 'apply' | 'destroy' = 'apply',
): Promise<TerraformRunResult> {
  let chain: Promise<void> = Promise.resolve();
  const result = await runInstrumented(s, cmd, {
    workdir: work,
    env,
    signal: ctx.signal,
    forceShutdown: ctx.signal,
    onLine: (line) => {
      chain = chain.then(() => ctx.log('info', line));
    },
    bin: s.terraformBin,
    operation,
  });
  await chain;
  // A saved apply that died to a signal nobody sent on purpose (the worker crashed, or the process was killed)
  // may have changed resources: the outcome is unknown, not a failure (TERRAFORM_EXECUTION section 7).
  if (cmd === 'apply-plan' && result.signal !== null && result.interrupted === null) {
    throw new AdapterProcessCrash(`terraform ${operation} was killed by ${result.signal}`);
  }
  if (result.interrupted === 'cancel') throw new AdapterError('CANCELLED', 'The operation was cancelled.');
  if (result.failure !== null) {
    throw new AdapterError(result.failure, failureMessage(cmd, result));
  }
  return result;
}

function failureMessage(cmd: TerraformCommand, result: TerraformRunResult): string {
  const tail = result.stderrTail
    .filter((line) => line.trim() !== '')
    .slice(-5)
    .join(' | ');
  const text = tail === '' ? `terraform ${cmd} failed` : `terraform ${cmd} failed: ${tail}`;
  return text.length > TF_MAX_MESSAGE ? `${text.slice(0, TF_MAX_MESSAGE)}...` : text;
}

async function showPlan(s: Settings, work: string, env: TerraformEnv, ctx: AdapterContext) {
  const result = await runInstrumented(s, 'show-plan', {
    workdir: work,
    env,
    signal: ctx.signal,
    forceShutdown: ctx.signal,
    onLine: () => undefined,
    bin: s.terraformBin,
  });
  if (result.failure !== null) throw new AdapterError(result.failure, failureMessage('show-plan', result));
  try {
    return parseTerraformPlanJson(JSON.parse(result.stdout));
  } catch {
    throw new AdapterError('TF_PLAN_FAILED', 'The saved plan could not be read.');
  }
}

function tfEnv(s: Settings, layout: Layout, secretsJson: string): TerraformEnv {
  return {
    kind: 'local_docker',
    pluginCacheDir: layout.pluginCache,
    path: s.path,
    ...(s.dockerHost !== null ? { dockerHost: s.dockerHost } : {}),
    secretsJson,
  };
}

function pathsOf(layout: Layout) {
  return { stateFile: layout.stateFile, modulesDir: './modules' };
}

function renderConfig(
  target: ProvisionerTarget,
  candidate: Candidate,
  images: ImageRef[],
  layout: Layout,
): Files {
  let files: Record<string, unknown>;
  try {
    files = generateTerraformConfig({ candidate, target, images, paths: pathsOf(layout) });
  } catch (err) {
    if (err instanceof GenerateError) {
      throw new AdapterError('TF_PLAN_FAILED', `The generated configuration was rejected: ${err.message}.`);
    }
    throw err;
  }
  return serializeConfig(files);
}

/** The config of a destroy: the last applied candidate with constant images and secrets, or no module at all. */
function destroyConfig(
  target: ProvisionerTarget,
  lastApplied: Candidate | null,
  layout: Layout,
): { files: Files; secrets: Record<string, string> } {
  if (lastApplied === null) {
    return { files: serializeConfig(generateEmptyConfig(pathsOf(layout))), secrets: {} };
  }
  const images = placeholderImages(imageMarkers(lastApplied));
  const secrets = placeholderSecrets(allSecretKeys(lastApplied));
  return { files: renderConfig(target, lastApplied, images, layout), secrets };
}

/** Components and their image kind, from the image markers of the container and postgres modules. */
function imageMarkers(candidate: Candidate): { component: string; kind: ImageRef['kind'] }[] {
  const out: { component: string; kind: ImageRef['kind'] }[] = [];
  for (const instance of candidate.ir.moduleInstances) {
    const marker = instance.inputs.image_id;
    if (typeof marker !== 'object' || marker === null) continue;
    const m = marker as Record<string, unknown>;
    if (typeof m.$buildRef === 'string') out.push({ component: m.$buildRef, kind: 'container' });
    else if (typeof m.$imageRef === 'string') out.push({ component: m.$imageRef, kind: 'container' });
    else if (typeof m.$postgresImage === 'string')
      out.push({ component: m.$postgresImage, kind: 'postgres' });
  }
  return out.sort((a, b) => compareCodePoints(a.component, b.component));
}

/**
 * Every secret key the candidate reads: the materialized keys, the secret references of the containers and the
 * password markers of the databases. A destroy plan needs a value for each of them.
 */
function allSecretKeys(candidate: Candidate): string[] {
  const keys = new Set<string>(candidate.ir.secretsToMaterialize.map((r) => r.secretKey));
  for (const instance of candidate.ir.moduleInstances) {
    for (const entry of secretEntriesOf(instance.inputs.secret_environment)) keys.add(entry.secretKey);
    const password = instance.inputs.password;
    if (isRecord(password) && typeof password.$secretKey === 'string') keys.add(password.$secretKey);
  }
  return [...keys].sort(compareCodePoints);
}

function secretEntriesOf(value: unknown): { name: string; secretKey: string }[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (e): e is { name: string; secretKey: string } =>
      isRecord(e) && typeof e.name === 'string' && typeof e.secretKey === 'string',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The values the plan reads: the materialized secrets, plus the connection URLs (`env:conn-<consumer>-<var>`).
 * The worker materializes only stored secrets, so the adapter composes each URL from the Postgres password, as
 * COMPILER section 7.2 defines: `postgresql://<user>:<password>@<host>:5432/<database>`, where the host is the
 * database's network alias. The composed value is never stored; the digest covers the stored values only.
 */
function planSecrets(candidate: Candidate, base: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...base };
  for (const instance of candidate.ir.moduleInstances) {
    if (instance.moduleId !== 'ld-container-service') continue;
    const consumer = instance.component ?? instance.instance;
    for (const entry of secretEntriesOf(instance.inputs.secret_environment)) {
      if (!entry.secretKey.startsWith('env:conn-') || Object.hasOwn(out, entry.secretKey)) continue;
      const databases = (instance.dependsOn ?? [])
        .map((name) => candidate.ir.moduleInstances.find((m) => m.instance === name))
        .filter((m) => m?.moduleId === 'ld-postgres');
      const db = databases[0];
      if (databases.length !== 1 || db === undefined) {
        throw new AdapterError(
          'TF_PLAN_FAILED',
          `DATABASE_URL of "${consumer}" cannot be composed: it needs exactly one postgres dependency.`,
        );
      }
      const dbComponent = db.component ?? db.instance;
      const password = base[`env:pg-${dbComponent}-password`];
      const user = db.inputs.user;
      const database = db.inputs.database;
      const alias = db.inputs.alias;
      if (
        password === undefined ||
        typeof user !== 'string' ||
        typeof database !== 'string' ||
        typeof alias !== 'string'
      ) {
        throw new AdapterError('TF_PLAN_FAILED', `The connection URL of "${consumer}" cannot be composed.`);
      }
      out[entry.secretKey] =
        `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${alias}:5432/${encodeURIComponent(database)}`;
    }
  }
  return out;
}

function valuesOf(secrets: SecretMaterial): Record<string, string> {
  if (secrets.kind !== 'values') {
    throw new AdapterError('INTERNAL_WORKER_ERROR', 'local_docker needs secret values, not SSM references.');
  }
  return secrets.values;
}

function assertLocal(candidate: Candidate): void {
  if (candidate.ir.target.kind !== 'local_docker') {
    throw new AdapterError('INTERNAL_WORKER_ERROR', 'The candidate is not a local_docker plan.');
  }
}

/**
 * Refuses inputs local_docker does not run, before any build starts. A prebuilt image reference has no build to
 * run, and a health path outside the accepted pattern would fail generation with a vague message.
 */
function rejectUnsupportedInputs(candidate: Candidate): void {
  for (const instance of candidate.ir.moduleInstances) {
    if (instance.moduleId !== 'ld-container-service') continue;
    const component = instance.component ?? instance.instance;
    const marker = instance.inputs.image_id as Record<string, unknown> | undefined;
    if (marker !== undefined && typeof marker.$imageRef === 'string') {
      throw new AdapterError(
        'BUILD_FAILED',
        `Component "${component}" uses a prebuilt image, which local_docker does not support yet. Build it from the repository instead.`,
      );
    }
    const path = instance.inputs.health_path;
    if (typeof path === 'string' && !/^\/[A-Za-z0-9._~/-]*$/.test(path)) {
      throw new AdapterError(
        'TF_PLAN_FAILED',
        `Component "${component}" has health path "${path}", which local_docker does not accept. Use only letters, digits and . _ ~ / - in the path.`,
      );
    }
  }
}

/** Builds one image. The build key comes from the worker; the adapter only runs the build. */
/**
 * Runs one build inside a `build` span and records `cf_build_duration_seconds` with the outcome (`succeeded`,
 * `cancelled` or `failed`).
 */
export async function instrumentedBuild(
  s: Settings,
  executor: BuildExecutor,
  req: BuildRequest,
  ctx: AdapterContext,
): Promise<Awaited<ReturnType<BuildExecutor['build']>>> {
  const telemetry = s.telemetry ?? NOOP_TELEMETRY;
  const started = ctx.clock.now().getTime();
  return telemetry.withSpan('build', { 'cf.target': 'local_docker', 'cf.build.kind': req.kind }, async () => {
    let outcome = 'succeeded';
    try {
      return await executor.build(req, ctx);
    } catch (err) {
      outcome = err instanceof BuildError && err.code === 'CANCELLED' ? 'cancelled' : 'failed';
      throw err;
    } finally {
      telemetry.record('cf_build_duration_seconds', (ctx.clock.now().getTime() - started) / 1000, {
        target: 'local_docker',
        outcome,
      });
    }
  });
}

async function buildOne(
  executor: BuildExecutor,
  s: Settings,
  layout: Layout,
  spec: BuildSpec,
  ctx: AdapterContext,
): Promise<ImageRef> {
  const labels = imageLabels({
    organizationId: ctx.organizationId,
    environmentId: ctx.environmentId,
    component: spec.component,
    buildKey: spec.buildKey,
    commitSha: spec.commitSha,
  });
  let req: BuildRequest;
  let scratch: string | null = null;
  if (spec.kind === 'container') {
    if (spec.snapshotDir === null || spec.context === null) {
      throw new BuildError('BUILD_FAILED', `Component "${spec.component}" has no snapshot to build from.`);
    }
    req = {
      kind: 'container',
      buildKey: spec.buildKey,
      component: spec.component,
      contextDir: join(spec.snapshotDir, spec.context),
      dockerfile: spec.dockerfile,
      labels,
      timeoutSeconds: BUILD_TIMEOUT_S,
      snapshotDir: spec.snapshotDir,
      repositoryTrusted: spec.trusted,
    };
  } else {
    if (!PINNED_BASE.test(s.postgresBaseImage)) {
      throw new BuildError('BUILD_FAILED', 'The postgres base image is not pinned by digest.');
    }
    await ensureDir(layout.workRoot);
    scratch = await mkdtemp(join(layout.workRoot, 'pg-'));
    await generatePostgresContext(scratch, s.postgresBaseImage, spec.seedSql);
    req = {
      kind: 'postgres',
      buildKey: spec.buildKey,
      component: spec.component,
      contextDir: scratch,
      dockerfile: 'Dockerfile',
      labels,
      timeoutSeconds: BUILD_TIMEOUT_S,
    };
  }
  try {
    const result = await instrumentedBuild(s, executor, req, ctx);
    return {
      component: spec.component,
      kind: spec.kind,
      buildKey: spec.buildKey,
      ref: result.ref,
      digest: result.digest,
    };
  } finally {
    if (scratch !== null) await removeDir(scratch);
  }
}

async function restrictState(layout: Layout): Promise<void> {
  if (!(await exists(layout.stateFile))) return;
  await chmod(layout.stateFile, 0o600);
}

/** True when the state file holds no resource. A missing or unreadable state counts as empty. */
async function stateIsEmpty(layout: Layout): Promise<boolean> {
  if (!(await exists(layout.stateFile))) return true;
  try {
    const parsed = JSON.parse(await readFile(layout.stateFile, 'utf8')) as { resources?: unknown[] };
    return (parsed.resources ?? []).length === 0;
  } catch {
    return false;
  }
}
