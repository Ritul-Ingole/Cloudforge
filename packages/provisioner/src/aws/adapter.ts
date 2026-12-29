import { cp, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DescribeImagesCommand, ImageNotFoundException } from '@aws-sdk/client-ecr';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { computeExecutionPlanDigest } from '../digest.js';
import { parseTerraformPlanJson } from '../terraform/plan-json.js';
import { runTerraform } from '../terraform/runner.js';
import type { TerraformRunOptions, TerraformRunResult } from '../terraform/runner.js';
import type { TerraformCommand } from '../terraform/commands.js';
import { serializeConfig } from '../local-docker/generate.js';
import type { TerraformEnv } from '../terraform/env.js';
import { summarizePlan } from '../terraform/summarize.js';
import { AdapterError, AdapterProcessCrash } from '../types.js';
import type { Endpoint } from '@cloudforge/contracts';
import type { ObservedResource } from '../types.js';
import type {
  ApplyInput,
  ApplyOutput,
  AdapterContext,
  DestroyInput,
  DestroyPlanInput,
  DestroyPlanOutput,
  HealthInput,
  HealthOutput,
  ImageRef,
  PrepareInput,
  PrepareOutput,
  ProvisionerAdapter,
  ObserveInput,
  ObserveOutput,
  ProvisionerTarget,
} from '../types.js';
import { generatePostgresContext } from '../build/postgres-image.js';
import type { Candidate } from '@cloudforge/compiler';
import { generateAwsEmptyConfig, generateAwsTerraformConfig } from './generate.js';
import type { AwsConfigFileName } from './generate.js';
import { assertAwsLiveAllowed } from './guard.js';
import type { AwsTargetConfig } from './types-aws.js';
import { assumeProvisionerRole } from './credentials.js';
import type { AssumedCredentials } from './credentials.js';
import { createAwsClients, createBaseStsClient } from './clients.js';
import type { AwsClients, AwsClientsFactory } from './clients.js';
import { buildImage, BUILD_POLL_MS } from './codebuild-executor.js';
import { checkEndpoints, publicIpOf } from './health.js';
import { observeTagged, verifyAbsent } from './tag-inventory.js';
import { getVerifiedArtifact, putArtifact } from './s3-artifacts.js';
import { deleteSecrets, writeSecrets } from './ssm.js';
import { ssmParameterName } from './ssm-names.js';
import { readSidecar, removeSidecars, sha256Hex, sidecarLayout, writeSidecar } from './sidecar.js';
import type { ApplySidecar, DestroySidecar, SidecarLayout } from './sidecar.js';

/**
 * The aws ProvisionerAdapter (CF-084, TERRAFORM_EXECUTION sections 2, 5, 12, 13; BUILD_MODEL section 4).
 *
 * Every method except `checkAvailability` runs the live guard first. Apply and destroy read the saved plan, the image
 * digests and the expected SHA-256 from the sidecar in the data folder; the worker's `images` and `artifact` inputs
 * are not used for aws (CF-084 owner rule 3).
 */

export type AwsAdapterSettings = {
  live: { enabled: boolean; allowedAccounts: readonly string[]; allowedRegions: readonly string[] };
  terraformBin: string;
  dataDir: string;
  /** `infra/modules/aws`: holds `env-base` and `ecs-env-task`. */
  modulesDir: string;
  /** `infra/provider-locks/aws/.terraform.lock.hcl`. */
  providerLockFile: string;
  /** Base image of the Postgres component, pinned by digest (the local executor uses the same value). */
  postgresBaseImage: string;
  clientsFactory?: AwsClientsFactory;
  baseSts?: (region: string) => ReturnType<typeof createBaseStsClient>;
  run?: (cmd: TerraformCommand, opts: TerraformRunOptions) => Promise<TerraformRunResult>;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic clock in milliseconds. Tests inject a fake one; production uses Date.now. */
  now?: () => number;
  pollMs?: number;
  destroyRetries?: number;
  destroyDelayMs?: number;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Interval between polls for the task's public IP during a health check. */
const IP_POLL_MS = 5_000;
export const MIN_HEALTH_TIMEOUT_S = 300;

/**
 * Public endpoints of an environment: each component with an ingress rule (tagged with its component) is public on
 * that rule's port, at the task's public IP. Empty until the service has a running task with a public IP.
 */
async function endpointsOf(clients: AwsClients, resources: ObservedResource[]): Promise<Endpoint[]> {
  const service = resources.find((r) => r.type === 'aws_ecs_service')?.providerId;
  if (service === undefined) return [];
  const [, , , region = '', account = ''] = service.split(':');
  const [, cluster = '', name = ''] = service.split(':').slice(5).join(':').split('/');
  const clusterArn = `arn:aws:ecs:${region}:${account}:cluster/${cluster}`;
  const ports = resources
    .filter((r) => r.type === 'aws_vpc_security_group_ingress_rule')
    .map((r) => ({
      component: r.labels['cloudforge.component'] ?? '',
      port: Number(r.attributes.from_port ?? 0),
    }))
    .filter((p) => p.component !== '' && p.port > 0)
    .sort((a, b) => (a.component < b.component ? -1 : a.component > b.component ? 1 : 0));
  if (ports.length === 0) return [];
  const ip = await publicIpOf({ ecs: clients.ecs, ec2: clients.ec2, cluster: clusterArn, service: name });
  if (ip === null) return [];
  return ports.map((p) => ({
    component: p.component,
    url: `http://${ip}:${String(p.port)}`,
    protocol: 'http' as const,
  }));
}

export function createAwsAdapter(s: AwsAdapterSettings): ProvisionerAdapter {
  const sleep = s.sleep ?? defaultSleep;
  const now = s.now ?? Date.now;
  const run = s.run ?? runTerraform;
  const factory: AwsClientsFactory = s.clientsFactory ?? createAwsClients;
  const baseSts = s.baseSts ?? createBaseStsClient;

  const configOf = (target: ProvisionerTarget): AwsTargetConfig => {
    if (target.config.kind !== 'aws')
      throw new AdapterError('TARGET_UNAVAILABLE', 'target is not an aws target');
    return target.config;
  };

  /** Checks 1 to 4 of the live guard, then the clients of the assumed role. */
  const guarded = async (
    target: ProvisionerTarget,
    ctx: AdapterContext,
  ): Promise<{ config: AwsTargetConfig; creds: AssumedCredentials; clients: AwsClients }> => {
    const config = configOf(target);
    const creds = await assertAwsLiveAllowed({
      liveEnabledEnv: s.live.enabled,
      target: { liveEnabled: target.liveEnabled, config },
      allowedAccounts: s.live.allowedAccounts,
      allowedRegions: s.live.allowedRegions,
      assumeRole: () =>
        assumeProvisionerRole({
          sts: baseSts(config.region),
          roleArn: config.provisionerRoleArn,
          operationId: ctx.operationId,
          organizationId: ctx.organizationId,
          environmentId: ctx.environmentId,
        }),
      callerAccount: async (c) => {
        const out = await factory(c, config.region).sts.send(new GetCallerIdentityCommand({}));
        return out.Account ?? '';
      },
    });
    return { config, creds, clients: factory(creds, config.region) };
  };

  const tfEnv = (
    creds: AssumedCredentials,
    config: AwsTargetConfig,
    layout: SidecarLayout,
  ): TerraformEnv => ({
    kind: 'aws',
    pluginCacheDir: join(layout.root, 'plugin-cache'),
    aws: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
      region: config.region,
    },
  });

  const runCmd = async (
    cmd: TerraformCommand,
    work: string,
    env: TerraformEnv,
    ctx: AdapterContext,
    extra: Partial<TerraformRunOptions> = {},
  ): Promise<TerraformRunResult> => {
    // Output lines are already redacted and capped by the runner. They go to the operation log in order.
    let chain: Promise<void> = Promise.resolve();
    const result = await run(cmd, {
      workdir: work,
      env,
      signal: ctx.signal,
      forceShutdown: ctx.signal,
      onLine: (line) => {
        chain = chain.then(() => ctx.log('info', line));
      },
      bin: s.terraformBin,
      ...extra,
    });
    await chain;
    // A saved apply killed by a signal nobody sent on purpose may have changed resources: outcome unknown,
    // not a failure (TERRAFORM_EXECUTION section 7; same rule as the local_docker adapter).
    if (cmd === 'apply-plan' && result.signal !== null && result.interrupted === null) {
      throw new AdapterProcessCrash(`terraform ${extra.operation ?? 'apply'} was killed by ${result.signal}`);
    }
    if (result.interrupted === 'cancel') throw new AdapterError('CANCELLED', 'The operation was cancelled.');
    if (result.failure !== null) {
      throw new AdapterError(result.failure, `Terraform ${cmd} failed.`);
    }
    return result;
  };

  /** Writes the generated files, the modules and the lock file into a fresh working directory. */
  const populate = async (work: string, files: Record<string, unknown>): Promise<void> => {
    const serialized = serializeConfig(files).files;
    for (const [name, text] of Object.entries(serialized)) {
      await writeFile(join(work, name), text, { mode: 0o600 });
    }
    await mkdir(join(work, 'modules'), { recursive: true });
    await cp(join(s.modulesDir, 'env-base'), join(work, 'modules', 'aws-env-base'), { recursive: true });
    await cp(join(s.modulesDir, 'ecs-env-task'), join(work, 'modules', 'aws-ecs-env-task'), {
      recursive: true,
    });
    await copyFile(s.providerLockFile, join(work, '.terraform.lock.hcl'));
  };

  const secretArns = (
    config: AwsTargetConfig,
    environmentId: string,
    keys: string[],
  ): Record<string, string> => {
    return Object.fromEntries(
      keys.map((k) => [
        k,
        `arn:aws:ssm:${config.region}:${config.accountId}:parameter${ssmParameterName(environmentId, k)}`,
      ]),
    );
  };

  /**
   * Every secret key the plan reads: the keys to materialize, plus each container secret of the task module (the
   * generator needs an ARN for each of them).
   */
  const secretKeysOf = (candidate: Candidate): string[] => {
    const keys = new Set(candidate.ir.secretsToMaterialize.map((r) => r.secretKey));
    const task = candidate.ir.moduleInstances.find((i) => i.instance === 'task');
    for (const container of (task?.inputs.containers ?? []) as { secrets?: { secretKey?: unknown }[] }[]) {
      for (const secret of container.secrets ?? [])
        if (typeof secret.secretKey === 'string') keys.add(secret.secretKey);
    }
    return [...keys].sort();
  };

  /** Image references keyed by component, as the generator expects. */
  const imageMap = (images: ImageRef[]): Record<string, string> =>
    Object.fromEntries(images.map((i) => [i.component, i.ref]));

  const stateKeyOf = (ctx: AdapterContext): string =>
    `envs/${ctx.organizationId}/${ctx.environmentId}/terraform.tfstate`;

  const destroyFiles = (
    config: AwsTargetConfig,
    stateKey: string,
    candidate: Candidate | null,
    images: ImageRef[],
    environmentId: string,
    keys: string[],
  ): Record<AwsConfigFileName, unknown> => {
    if (candidate === null) return generateAwsEmptyConfig({ target: { kind: 'aws', config }, stateKey });
    return generateAwsTerraformConfig({
      candidate,
      target: { kind: 'aws', config },
      images: imageMap(images),
      ssmArns: secretArns(config, environmentId, keys),
      stateKey,
      modulesDir: './modules',
    });
  };

  return {
    kind: 'aws',

    checkAvailability() {
      if (!s.live.enabled) {
        return Promise.resolve({
          status: 'unavailable' as const,
          reason: 'CF_AWS_LIVE_ENABLED is not true.',
        });
      }
      return Promise.resolve({ status: 'available' as const, reason: null });
    },

    async prepare(input: PrepareInput, ctx: AdapterContext): Promise<PrepareOutput> {
      const { config, creds, clients } = await guarded(input.target, ctx);
      const layout = sidecarLayout(s.dataDir, ctx.organizationId, ctx.environmentId);
      const reusable = new Map(input.existingImages.map((i) => [i.buildKey, i]));
      const images: (ImageRef & { reused: boolean })[] = [];
      const work = await mkdtemp(join(tmpdir(), 'cf-aws-prepare-'));
      try {
        for (const spec of [...input.buildSpecs].sort((a, b) => (a.component < b.component ? -1 : 1))) {
          const hit = reusable.get(spec.buildKey);
          if (hit !== undefined) {
            images.push({ ...hit, reused: true });
            continue;
          }
          let contextDir: string;
          if (spec.kind === 'postgres') {
            contextDir = join(work, `ctx-${spec.component}`);
            await generatePostgresContext(contextDir, s.postgresBaseImage, spec.seedSql);
          } else {
            if (spec.snapshotDir === null)
              throw new AdapterError('BUILD_FAILED', 'The build has no source snapshot.');
            contextDir = join(spec.snapshotDir, spec.context ?? '.');
          }
          const ref = await buildImage({
            codebuild: clients.codebuild,
            s3: clients.s3,
            project: config.codebuildProjectName,
            bucket: config.artifactsBucket,
            organizationId: ctx.organizationId,
            buildKey: spec.buildKey,
            ecrUri: config.ecrRepositoryUri,
            dockerfile: spec.kind === 'postgres' ? 'Dockerfile' : spec.dockerfile,
            snapshotRoot: spec.kind === 'postgres' ? contextDir : (spec.snapshotDir ?? contextDir),
            contextDir,
            signal: ctx.signal,
            log: (m) => void ctx.log('info', m),
            sleep,
            pollMs: s.pollMs ?? BUILD_POLL_MS,
          });
          const digest = ref.slice(ref.indexOf('@') + 1);
          images.push({
            component: spec.component,
            kind: spec.kind,
            buildKey: spec.buildKey,
            ref,
            digest,
            reused: false,
          });
        }
        const refs: ImageRef[] = images.map((i) => ({
          component: i.component,
          kind: i.kind,
          buildKey: i.buildKey,
          ref: i.ref,
          digest: i.digest,
        }));
        const secretKeys = secretKeysOf(input.candidate);
        const stateKey = stateKeyOf(ctx);
        const files = generateAwsTerraformConfig({
          candidate: input.candidate,
          target: { kind: 'aws', config },
          images: imageMap(refs),
          ssmArns: secretArns(config, ctx.environmentId, secretKeys),
          stateKey,
          modulesDir: './modules',
        });
        const configDigest = serializeConfig(files).configDigest;
        const dir = join(work, 'tf');
        await mkdir(dir, { recursive: true });
        await populate(dir, files);
        const env = tfEnv(creds, config, layout);
        await runCmd('init', dir, env, ctx);
        await runCmd('plan', dir, env, ctx);
        const shown = await runCmd('show-plan', dir, env, ctx);
        const parsed = parseTerraformPlanJson(JSON.parse(shown.stdout));
        const summary = summarizePlan(parsed, configDigest, refs);
        const planBytes = await readFile(join(dir, 'tfplan'));
        const planKey = `tfplans/${ctx.organizationId}/${ctx.environmentId}/${ctx.operationId}.tfplan`;
        const planSha256 = await putArtifact({
          s3: clients.s3,
          bucket: config.artifactsBucket,
          key: planKey,
          body: planBytes,
        });
        const sidecar: ApplySidecar = {
          kind: 'apply',
          environmentId: ctx.environmentId,
          configDigest,
          planKey,
          planSha256,
          planBytes: planBytes.length,
          images: refs,
          secretKeys,
        };
        await writeSidecar(layout.apply, sidecar);
        return {
          images,
          configDigest,
          artifact: {
            uri: `s3://${config.artifactsBucket}/${planKey}`,
            sha256: planSha256,
            sizeBytes: planBytes.length,
          },
          summary,
          executionPlanDigest: computeExecutionPlanDigest('aws', summary),
        };
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },

    async apply(input: ApplyInput, ctx: AdapterContext): Promise<ApplyOutput> {
      const { config, creds, clients } = await guarded(input.target, ctx);
      const layout = sidecarLayout(s.dataDir, ctx.organizationId, ctx.environmentId);
      // Owner rule 3: the sidecar decides the plan, the images and the digest. The worker's images and artifact are ignored.
      const sidecar = await readSidecar(layout.apply, 'apply');
      if (sidecar === null || sidecar.kind !== 'apply') {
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
      if (input.secrets.kind !== 'values')
        throw new AdapterError('INTERNAL_WORKER_ERROR', 'aws apply needs the secret values.');
      const values = composeConnectionSecrets(input.secrets.values, input.candidate);
      for (const key of sidecar.secretKeys) {
        if (values[key] === undefined)
          throw new AdapterError('TF_PLAN_STALE', 'A secret of the plan is missing. Prepare the plan again.');
      }
      const planBytes = await getVerifiedArtifact({
        s3: clients.s3,
        bucket: config.artifactsBucket,
        key: sidecar.planKey,
        expectedSha256: sidecar.planSha256,
      });

      const work = await mkdtemp(join(tmpdir(), 'cf-aws-apply-'));
      try {
        // The configuration is rebuilt from the sidecar's images; its digest must match the approved one.
        const files = generateAwsTerraformConfig({
          candidate: input.candidate,
          target: { kind: 'aws', config },
          images: imageMap(sidecar.images),
          ssmArns: secretArns(config, ctx.environmentId, sidecar.secretKeys),
          stateKey: stateKeyOf(ctx),
          modulesDir: './modules',
        });
        if (serializeConfig(files).configDigest !== sidecar.configDigest) {
          throw new AdapterError(
            'APPROVAL_INVALID_AT_EXECUTION',
            'The configuration changed since the plan was saved.',
          );
        }
        await populate(work, files);
        await writeFile(join(work, 'tfplan'), planBytes, { mode: 0o600 });
        const env = tfEnv(creds, config, layout);
        await writeSecrets({
          ssm: clients.ssm,
          region: config.region,
          accountId: config.accountId,
          environmentId: ctx.environmentId,
          values: Object.fromEntries(sidecar.secretKeys.map((k) => [k, values[k] ?? ''])),
          tags: { 'cloudforge.org': ctx.organizationId, 'cloudforge.env': ctx.environmentId },
        });
        await runCmd('init', work, env, ctx);
        await runCmd('apply-plan', work, env, ctx, { operation: 'apply' });
        return { outputs: {} };
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },

    async verifyHealth(input: HealthInput, ctx: AdapterContext): Promise<HealthOutput> {
      const { config, clients } = await guarded(input.target, ctx);
      const serviceName = taskNamePrefix(input.candidate);
      const timeoutMs = Math.max(input.timeoutSeconds, MIN_HEALTH_TIMEOUT_S) * 1000;
      const started = now();
      // The task may not have its public IP yet: poll for it until the health timeout is used up.
      let ip: string | null;
      for (;;) {
        ip = await publicIpOf({
          ecs: clients.ecs,
          ec2: clients.ec2,
          cluster: config.clusterArn,
          service: serviceName,
        });
        if (ip !== null || now() - started >= timeoutMs) break;
        if (ctx.signal.aborted) throw new AdapterError('TF_APPLY_FAILED', 'The health check was cancelled.');
        await sleep(IP_POLL_MS);
      }
      if (ip === null) {
        return {
          healthy: false,
          checks: input.endpoints.map((e) => ({
            component: e.component,
            attempts: 0,
            lastStatus: null,
            ok: false,
            error: 'no public IP yet',
          })),
        };
      }
      const endpoints = input.endpoints.map((e) => {
        const u = new URL(e.url);
        return { component: e.component, port: Number(u.port || 80), path: u.pathname || '/' };
      });
      return checkEndpoints({
        ip,
        endpoints,
        timeoutSeconds: input.timeoutSeconds,
        fetchStatus: async (url, signal) => {
          const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
          return res.status;
        },
        sleep,
        now,
        signal: ctx.signal,
      });
    },

    async planDestroy(input: DestroyPlanInput, ctx: AdapterContext): Promise<DestroyPlanOutput> {
      const { config, creds } = await guarded(input.target, ctx);
      const layout = sidecarLayout(s.dataDir, ctx.organizationId, ctx.environmentId);
      const applySidecar = await readSidecar(layout.apply, 'apply');
      const images = applySidecar?.kind === 'apply' ? applySidecar.images : [];
      const keys = applySidecar?.kind === 'apply' ? applySidecar.secretKeys : [];
      const files = destroyFiles(
        config,
        stateKeyOf(ctx),
        input.lastAppliedCandidate,
        images,
        ctx.environmentId,
        keys,
      );
      const work = await mkdtemp(join(tmpdir(), 'cf-aws-destroy-plan-'));
      try {
        await populate(work, files);
        const env = tfEnv(creds, config, layout);
        await runCmd('init', work, env, ctx);
        await runCmd('plan-destroy', work, env, ctx, { planFile: 'destroy.tfplan' });
        const shown = await runCmd('show-plan', work, env, ctx, { planFile: 'destroy.tfplan' });
        const parsed = parseTerraformPlanJson(JSON.parse(shown.stdout));
        const summary = summarizePlan(parsed, serializeConfig(files).configDigest, images);
        const bytes = await readFile(join(work, 'destroy.tfplan'));
        await mkdir(layout.dir, { recursive: true, mode: 0o700 });
        await writeFile(layout.destroyPlan, bytes, { mode: 0o600 });
        const sidecar: DestroySidecar = {
          kind: 'destroy',
          environmentId: ctx.environmentId,
          planSha256: sha256Hex(bytes),
          planBytes: bytes.length,
          planFile: layout.destroyPlan,
          secretKeys: keys,
        };
        await writeSidecar(layout.destroy, sidecar);
        return {
          empty: parsed.changes.length === 0,
          artifact: { uri: layout.destroyPlan, sha256: sidecar.planSha256, sizeBytes: bytes.length },
          summary,
        };
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },

    async destroy(input: DestroyInput, ctx: AdapterContext): Promise<void> {
      const { config, creds, clients } = await guarded(input.target, ctx);
      const layout = sidecarLayout(s.dataDir, ctx.organizationId, ctx.environmentId);
      const destroySidecar = await readSidecar(layout.destroy, 'destroy');
      if (destroySidecar === null || destroySidecar.kind !== 'destroy') {
        throw new AdapterError('TF_PLAN_STALE', 'There is no saved destroy plan. Plan the destroy again.');
      }
      const bytes = await readFile(layout.destroyPlan).catch(() => null);
      if (bytes === null || sha256Hex(bytes) !== destroySidecar.planSha256) {
        throw new AdapterError(
          'APPROVAL_INVALID_AT_EXECUTION',
          'The saved destroy plan changed. Plan the destroy again.',
        );
      }
      const applySidecar = await readSidecar(layout.apply, 'apply');
      const images = applySidecar?.kind === 'apply' ? applySidecar.images : [];
      const keys = destroySidecar.secretKeys;
      const work = await mkdtemp(join(tmpdir(), 'cf-aws-destroy-'));
      try {
        const files = destroyFiles(
          config,
          stateKeyOf(ctx),
          input.lastAppliedCandidate,
          images,
          ctx.environmentId,
          keys,
        );
        await populate(work, files);
        await writeFile(join(work, 'destroy.tfplan'), bytes, { mode: 0o600 });
        const env = tfEnv(creds, config, layout);
        await runCmd('init', work, env, ctx);
        await runCmd('apply-plan', work, env, ctx, { planFile: 'destroy.tfplan', operation: 'destroy' });
      } finally {
        await rm(work, { recursive: true, force: true });
      }
      // The parameters carry the environment tag, so they go first: the absence check must not see them.
      await deleteSecrets({ ssm: clients.ssm, environmentId: ctx.environmentId, secretKeys: keys });
      await verifyAbsent({
        clients,
        environmentId: ctx.environmentId,
        retries: s.destroyRetries ?? 5,
        delayMs: s.destroyDelayMs ?? 10_000,
        sleep,
      });
      await removeSidecars(layout);
    },

    async observe(input: ObserveInput, ctx: AdapterContext): Promise<ObserveOutput> {
      const { clients } = await guarded(input.target, ctx);
      const filters =
        input.mode === 'environment'
          ? { 'cloudforge.env': input.environmentId }
          : { 'cloudforge.managed': 'true' };
      const expected = input.mode === 'environment' ? input.expected : [];
      const resources = await observeTagged({ clients, filters, expected });
      const endpoints = input.mode === 'environment' ? await endpointsOf(clients, resources) : [];
      return { resources, endpoints };
    },

    async imageExists(ref: ImageRef, target: ProvisionerTarget): Promise<boolean> {
      const ctx: AdapterContext = {
        organizationId: '',
        environmentId: '',
        operationId: 'image-check',
        attempt: 1,
        signal: new AbortController().signal,
        isCancelRequested: () => false,
        log: () => Promise.resolve(),
        clock: { now: () => new Date() },
        dataDir: s.dataDir,
      };
      const { config, clients } = await guarded(target, ctx);
      const repository = config.ecrRepositoryUri.split('/').slice(1).join('/');
      try {
        await clients.ecr.send(
          new DescribeImagesCommand({ repositoryName: repository, imageIds: [{ imageDigest: ref.digest }] }),
        );
        return true;
      } catch (err) {
        if (err instanceof ImageNotFoundException) return false;
        if (err instanceof Error && err.name === 'ImageNotFoundException') return false;
        throw err;
      }
    },
  };
}

/**
 * Composes the `env:conn-*` secrets (DATABASE_URL) that the worker does not materialize, from the Postgres password of
 * the same task. The host is `localhost`: containers of one Fargate task share the network namespace (the local adapter
 * uses the docker network alias instead). A missing password is refused.
 */
export function composeConnectionSecrets(
  base: Record<string, string>,
  candidate: Candidate,
): Record<string, string> {
  const out: Record<string, string> = { ...base };
  const task = candidate.ir.moduleInstances.find((i) => i.instance === 'task');
  const containers = (task?.inputs.containers ?? []) as {
    name: string;
    port: number;
    environment: Record<string, string>;
    secrets: { name: string; secretKey: string }[];
  }[];
  const db = containers.find((c) => c.environment.POSTGRES_USER !== undefined);
  for (const consumer of containers) {
    for (const secret of consumer.secrets) {
      if (!secret.secretKey.startsWith('env:conn-') || Object.hasOwn(out, secret.secretKey)) continue;
      const pwKey = db?.secrets.find((s) => s.name === 'POSTGRES_PASSWORD')?.secretKey;
      const password = pwKey === undefined ? undefined : base[pwKey];
      if (db === undefined || password === undefined) {
        throw new AdapterError(
          'TF_PLAN_FAILED',
          `The connection URL of "${consumer.name}" cannot be composed.`,
        );
      }
      const user = db.environment.POSTGRES_USER ?? '';
      const name = db.environment.POSTGRES_DB ?? '';
      out[secret.secretKey] =
        `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@localhost:${String(db.port)}/${encodeURIComponent(name)}`;
    }
  }
  return out;
}

/** The ECS service of an environment is named after the environment prefix (the task module's `name_prefix`). */
function taskNamePrefix(candidate: Candidate): string {
  const task = candidate.ir.moduleInstances.find((i) => i.instance === 'task');
  const prefix = task?.inputs.name_prefix;
  if (typeof prefix !== 'string')
    throw new AdapterError('INTERNAL_WORKER_ERROR', 'the environment has no task module');
  return prefix;
}
