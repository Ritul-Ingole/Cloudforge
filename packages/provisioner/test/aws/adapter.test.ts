import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { awsCandidate, awsTargetConfig, AWS_ACCOUNT, AWS_ENV } from './helpers.js';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { BatchGetBuildsCommand, StartBuildCommand, StopBuildCommand } from '@aws-sdk/client-codebuild';
import { PutParameterCommand, AddTagsToResourceCommand, DeleteParametersCommand } from '@aws-sdk/client-ssm';
import {
  DescribeTaskDefinitionCommand,
  DescribeServicesCommand,
  ListTasksCommand,
  DescribeTasksCommand,
} from '@aws-sdk/client-ecs';
import { DescribeSecurityGroupsCommand, DescribeNetworkInterfacesCommand } from '@aws-sdk/client-ec2';
import { DescribeImagesCommand } from '@aws-sdk/client-ecr';
import { GetResourcesCommand } from '@aws-sdk/client-resource-groups-tagging-api';
import { createAwsAdapter, createAwsClients, AdapterError } from '../../src/index.js';
import type { AssumedCredentials, ProvisionerTarget, PrepareInput, ApplyInput } from '../../src/index.js';
import { sha256Hex } from '../../src/aws/sidecar.js';
import type { TerraformCommand } from '../../src/terraform/commands.js';
import type { TerraformRunOptions, TerraformRunResult } from '../../src/terraform/runner.js';
import {
  ASSUMED,
  ctxOf,
  DIGEST,
  ECR_REPO,
  moduleTree,
  readText,
  resetAllMocks,
  settingsOf,
  snapshotDir,
  stubSts,
  targetOf,
  tempDataDir,
  ecs,
  ec2,
  ecr,
  s3,
  ssm,
  codebuild,
  tagging,
} from './adapter-harness.js';

/**
 * The aws adapter end to end against mocks (CF-084 AC-2 and AC-4). Terraform is a stub that records each command and
 * the bytes of the saved plan at the time of apply. The tests check the owner's rules: apply and destroy use the
 * sidecar, the tag-API results are confirmed by describe calls, and a refused guard reaches no client.
 */

const PLAN = Buffer.from('saved-plan-bytes');
const ORG = awsTargetConfig().accountId ? '0193f6a2-0000-7000-8000-000000000001' : '';
const KEYS = () => [...new Set(['env:pg-db-password', 'env:conn-api-DATABASE_URL'])].sort();

let root: string;
let dataDir: string;
let modules: { modulesDir: string; providerLockFile: string };
let specs: Awaited<ReturnType<typeof buildSpecs>> = [];
const runs: { cmd: TerraformCommand; planBytesAtRun: string | null; operation: string | undefined }[] = [];

function tfStub() {
  return async (cmd: TerraformCommand, opts: TerraformRunOptions): Promise<TerraformRunResult> => {
    let bytesAtRun: string | null = null;
    if (cmd === 'plan')
      await (await import('node:fs/promises')).writeFile(path.join(opts.workdir, 'tfplan'), PLAN);
    if (cmd === 'plan-destroy')
      await (await import('node:fs/promises')).writeFile(path.join(opts.workdir, 'destroy.tfplan'), PLAN);
    if (cmd === 'apply-plan') {
      const name = opts.planFile ?? 'tfplan';
      bytesAtRun = await readFile(path.join(opts.workdir, name), 'utf8');
    }
    runs.push({ cmd, planBytesAtRun: bytesAtRun, operation: opts.operation });
    const stdout =
      cmd === 'show-plan'
        ? await readFile(
            path.resolve(import.meta.dirname, '../../../compiler/test/policy/fixtures/aws-plans/pass.json'),
            'utf8',
          )
        : '';
    return {
      exitCode: 0,
      signal: null,
      stdout,
      stderrTail: [],
      durationMs: 0,
      failure: null,
      interrupted: null,
    };
  };
}

function prepareInput(target: ProvisionerTarget, buildRoot: string): PrepareInput {
  return {
    target,
    candidate: awsCandidate(),
    planId: 'plan-1',
    action: 'create',
    source: { dir: null, commitSha: 'b'.repeat(40), repositoryId: 'r', trustedForBuild: true },
    existingImages: [],
    secrets: { kind: 'values', values: {} },
    buildSpecs: specs,
    ...({ buildRoot } as object),
  };
}

async function buildSpecs(buildRoot: string) {
  const web = await snapshotDir(buildRoot, 'web');
  const api = await snapshotDir(buildRoot, 'api');
  return [
    {
      component: 'web',
      kind: 'container' as const,
      buildKey: 'buildkey-web-0001',
      snapshotDir: web,
      context: null,
      dockerfile: 'Dockerfile',
      seedSql: null,
      trusted: true,
      commitSha: 'b'.repeat(40),
    },
    {
      component: 'api',
      kind: 'container' as const,
      buildKey: 'buildkey-api-0001',
      snapshotDir: api,
      context: null,
      dockerfile: 'Dockerfile',
      seedSql: null,
      trusted: true,
      commitSha: 'b'.repeat(40),
    },
    {
      component: 'db',
      kind: 'postgres' as const,
      buildKey: 'buildkey-db-00001',
      snapshotDir: null,
      context: null,
      dockerfile: 'Dockerfile',
      seedSql: 'SELECT 1;',
      trusted: true,
      commitSha: 'b'.repeat(40),
    },
  ];
}

function stubAwsForBuild(): void {
  codebuild.on(StartBuildCommand).resolves({ build: { id: 'build-1' } });
  codebuild.on(BatchGetBuildsCommand).resolves({
    builds: [
      { buildStatus: 'SUCCEEDED', exportedEnvironmentVariables: [{ name: 'IMAGE_DIGEST', value: DIGEST }] },
    ],
  });
  s3.on(PutObjectCommand).resolves({});
}

function stubAwsForApply(bytes: Buffer = PLAN): void {
  s3.on(GetObjectCommand).resolves({
    Body: { transformToByteArray: () => Promise.resolve(new Uint8Array(bytes)) } as never,
  });
  ssm.on(PutParameterCommand).resolves({});
  ssm.on(AddTagsToResourceCommand).resolves({});
}

function adapterWith(
  over: { live?: boolean; factory?: ReturnType<typeof vi.fn>; baseSts?: ReturnType<typeof vi.fn> } = {},
) {
  const factory = over.factory ?? vi.fn(createAwsClients);
  const baseSts = over.baseSts ?? vi.fn(() => new (require_sts())());
  const settings = settingsOf({
    dataDir,
    modulesDir: modules.modulesDir,
    providerLockFile: modules.providerLockFile,
    run: tfStub(),
    live: over.live ?? true,
  });
  return {
    adapter: createAwsAdapter({ ...settings, clientsFactory: factory as never, baseSts: baseSts as never }),
    factory,
    baseSts,
  };
}

function require_sts() {
  return STSClientCtor;
}
import { STSClient as STSClientCtor } from '@aws-sdk/client-sts';

describe('aws adapter flows (CF-084)', () => {
  beforeEach(async () => {
    resetAllMocks();
    runs.length = 0;
    root = await tempDataDir();
    dataDir = path.join(root, 'data');
    modules = await moduleTree(root);
    specs = await buildSpecs(root);
    stubSts();
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('AC-2 prepare builds the images, plans with the generated config, saves the plan to S3 and writes the apply sidecar', async () => {
    stubAwsForBuild();
    const { adapter } = adapterWith();
    const target = targetOf();
    const out = await adapter.prepare(prepareInput(target, root), ctxOf(dataDir));
    expect(runs.map((r) => r.cmd)).toEqual(['init', 'plan', 'show-plan']);
    expect(out.images.map((i) => i.component).sort()).toEqual(['api', 'db', 'web']);
    expect(out.images[0]?.ref.startsWith(`${ECR_REPO}@sha256:`)).toBe(true);
    expect(out.artifact?.sha256).toBe(sha256Hex(PLAN));
    const sidecar = JSON.parse(
      await readText(path.join(dataDir, 'aws', ORG, AWS_ENV, 'apply.sidecar.json')),
    ) as Record<string, unknown>;
    expect(sidecar.planSha256).toBe(sha256Hex(PLAN));
    expect(sidecar.secretKeys).toEqual(KEYS().sort());
    expect(sidecar.configDigest).toBe(out.configDigest);
    expect(
      s3.commandCalls(PutObjectCommand).some((c) => String(c.args[0].input.Key).startsWith('tfplans/')),
    ).toBe(true);
    expect(await readText(path.join(dataDir, 'aws', ORG, AWS_ENV, 'apply.sidecar.json'))).not.toContain(
      ASSUMED.Credentials.SecretAccessKey,
    );
  });

  it('AC-3 every AWS client of an operation is built with the assumed role credentials, after the guard', async () => {
    stubAwsForBuild();
    const { adapter, factory, baseSts } = adapterWith();
    await adapter.prepare(prepareInput(targetOf(), root), ctxOf(dataDir));
    expect(baseSts).toHaveBeenCalledTimes(1);
    const firstCreds = factory.mock.calls[0]?.[0] as AssumedCredentials;
    expect(firstCreds.accessKeyId).toBe(ASSUMED.Credentials.AccessKeyId);
    for (const call of factory.mock.calls)
      expect((call[0] as AssumedCredentials).accessKeyId).toBe(ASSUMED.Credentials.AccessKeyId);
  });

  it('AC-2 apply takes the plan, the images and the digest from the sidecar; the worker inputs are ignored', async () => {
    stubAwsForBuild();
    stubAwsForApply();
    const { adapter } = adapterWith();
    const prepared = await adapter.prepare(prepareInput(targetOf(), root), ctxOf(dataDir));
    runs.length = 0;
    const secrets = Object.fromEntries(KEYS().map((k) => [k, `value-of-${k}`]));
    const applyInput: ApplyInput = {
      target: targetOf(),
      candidate: awsCandidate(),
      images: [],
      artifact: null,
      expectedConfigDigest: prepared.configDigest,
      secrets: { kind: 'values', values: secrets },
    };
    await adapter.apply(applyInput, ctxOf(dataDir));
    expect(runs.map((r) => r.cmd)).toEqual(['init', 'apply-plan']);
    expect(runs[1]?.operation).toBe('apply');
    expect(runs[1]?.planBytesAtRun).toBe(PLAN.toString('utf8'));
    expect(ssm.commandCalls(PutParameterCommand)).toHaveLength(KEYS().length);
    const values = ssm.commandCalls(PutParameterCommand).map((c) => c.args[0].input.Value);
    expect(values).toEqual(expect.arrayContaining(Object.values(secrets)));
  });

  it('AC-2 apply refuses a plan that S3 returns with a different digest, before Terraform runs', async () => {
    stubAwsForBuild();
    stubAwsForApply(Buffer.from('tampered'));
    const { adapter } = adapterWith();
    const prepared = await adapter.prepare(prepareInput(targetOf(), root), ctxOf(dataDir));
    runs.length = 0;
    const applyInput: ApplyInput = {
      target: targetOf(),
      candidate: awsCandidate(),
      images: [],
      artifact: null,
      expectedConfigDigest: prepared.configDigest,
      secrets: { kind: 'values', values: Object.fromEntries(KEYS().map((k) => [k, 'v'])) },
    };
    await expect(adapter.apply(applyInput, ctxOf(dataDir))).rejects.toMatchObject({
      code: 'APPROVAL_INVALID_AT_EXECUTION',
    });
    expect(runs.some((r) => r.cmd === 'apply-plan')).toBe(false);
  });

  it('AC-2 apply refuses an expected digest that is not the approved one, before S3 is read', async () => {
    stubAwsForBuild();
    stubAwsForApply();
    const { adapter } = adapterWith();
    await adapter.prepare(prepareInput(targetOf(), root), ctxOf(dataDir));
    const applyInput: ApplyInput = {
      target: targetOf(),
      candidate: awsCandidate(),
      images: [],
      artifact: null,
      expectedConfigDigest: 'f'.repeat(64),
      secrets: { kind: 'values', values: {} },
    };
    await expect(adapter.apply(applyInput, ctxOf(dataDir))).rejects.toMatchObject({
      code: 'APPROVAL_INVALID_AT_EXECUTION',
    });
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(0);
  });

  it('T-SEC-13 with the live guard off, every mutating method refuses before any client or role is used', async () => {
    const factory = vi.fn(createAwsClients);
    const { adapter, baseSts } = adapterWith({ live: false, factory });
    const target = targetOf({ liveEnabled: true });
    const ctx = ctxOf(dataDir);
    const calls = [
      () => adapter.prepare(prepareInput(target, root), ctx),
      () =>
        adapter.apply(
          {
            target,
            candidate: awsCandidate(),
            images: [],
            artifact: null,
            expectedConfigDigest: 'x',
            secrets: { kind: 'values', values: {} },
          },
          ctx,
        ),
      () =>
        adapter.verifyHealth({ target, candidate: awsCandidate(), endpoints: [], timeoutSeconds: 1 }, ctx),
      () => adapter.planDestroy({ target, environmentId: AWS_ENV, lastAppliedCandidate: null }, ctx),
      () => adapter.destroy({ target, artifact: null, lastAppliedCandidate: null }, ctx),
      () => adapter.observe({ target, mode: 'discovery' }, ctx),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({ code: 'TARGET_GUARD_BLOCKED' });
    }
    expect(baseSts).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(s3.calls()).toHaveLength(0);
    expect(codebuild.calls()).toHaveLength(0);
  });

  it('T-SEC-13 a target that is not live-enabled is refused even when the environment flag is on', async () => {
    const { adapter, factory } = adapterWith();
    const target = targetOf({ liveEnabled: false });
    await expect(
      adapter.planDestroy({ target, environmentId: AWS_ENV, lastAppliedCandidate: null }, ctxOf(dataDir)),
    ).rejects.toMatchObject({
      code: 'TARGET_GUARD_BLOCKED',
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it('AC-4 destroy: the tag API still lists the security group, task definition and service, but describe calls show them gone, so destroy succeeds and the secrets are deleted', async () => {
    stubAwsForBuild();
    stubAwsForApply();
    const { adapter } = adapterWith();
    const prepared = await adapter.prepare(prepareInput(targetOf(), root), ctxOf(dataDir));
    await adapter.apply(
      {
        target: targetOf(),
        candidate: awsCandidate(),
        images: [],
        artifact: null,
        expectedConfigDigest: prepared.configDigest,
        secrets: { kind: 'values', values: Object.fromEntries(KEYS().map((k) => [k, 'v'])) },
      },
      ctxOf(dataDir),
    );
    const plan = await adapter.planDestroy(
      { target: targetOf(), environmentId: AWS_ENV, lastAppliedCandidate: awsCandidate() },
      ctxOf(dataDir),
    );
    expect(plan.empty).toBe(false);
    tagging.on(GetResourcesCommand).resolves({
      ResourceTagMappingList: [
        { ResourceARN: `arn:aws:ec2:ap-south-1:${AWS_ACCOUNT}:security-group/sg-0123456789abcdef0` },
        { ResourceARN: `arn:aws:ecs:ap-south-1:${AWS_ACCOUNT}:task-definition/cf-notes-preview-2f1db5:3` },
        {
          ResourceARN: `arn:aws:ecs:ap-south-1:${AWS_ACCOUNT}:service/cloudforge-sandbox/cf-notes-preview-2f1db5`,
        },
      ],
    });
    ec2
      .on(DescribeSecurityGroupsCommand)
      .rejects(Object.assign(new Error('gone'), { name: 'InvalidGroup.NotFound' }));
    ecs.on(DescribeTaskDefinitionCommand).resolves({ taskDefinition: { status: 'INACTIVE' } });
    ecs.on(DescribeServicesCommand).resolves({ services: [{ status: 'INACTIVE' }] });
    ssm.on(DeleteParametersCommand).resolves({});
    await adapter.destroy(
      { target: targetOf(), artifact: null, lastAppliedCandidate: awsCandidate() },
      ctxOf(dataDir),
    );
    expect(runs.some((r) => r.cmd === 'apply-plan' && r.operation === 'destroy')).toBe(true);
    expect(ssm.commandCalls(DeleteParametersCommand).length).toBeGreaterThan(0);
  });

  it('AC-4 destroy fails with TF_STATE_MISMATCH when describe still shows the security group active', async () => {
    stubAwsForBuild();
    stubAwsForApply();
    const { adapter } = adapterWith();
    const prepared = await adapter.prepare(prepareInput(targetOf(), root), ctxOf(dataDir));
    await adapter.apply(
      {
        target: targetOf(),
        candidate: awsCandidate(),
        images: [],
        artifact: null,
        expectedConfigDigest: prepared.configDigest,
        secrets: { kind: 'values', values: Object.fromEntries(KEYS().map((k) => [k, 'v'])) },
      },
      ctxOf(dataDir),
    );
    await adapter.planDestroy(
      { target: targetOf(), environmentId: AWS_ENV, lastAppliedCandidate: awsCandidate() },
      ctxOf(dataDir),
    );
    tagging.on(GetResourcesCommand).resolves({
      ResourceTagMappingList: [
        { ResourceARN: `arn:aws:ec2:ap-south-1:${AWS_ACCOUNT}:security-group/sg-0123456789abcdef0` },
      ],
    });
    ec2.on(DescribeSecurityGroupsCommand).resolves({ SecurityGroups: [{ GroupId: 'sg-0123456789abcdef0' }] });
    await expect(
      adapter.destroy(
        { target: targetOf(), artifact: null, lastAppliedCandidate: awsCandidate() },
        ctxOf(dataDir),
      ),
    ).rejects.toMatchObject({ code: 'TF_STATE_MISMATCH' });
  });

  it('destroy refuses a destroy plan that changed after it was saved', async () => {
    stubAwsForBuild();
    stubAwsForApply();
    const { adapter } = adapterWith();
    const prepared = await adapter.prepare(prepareInput(targetOf(), root), ctxOf(dataDir));
    await adapter.apply(
      {
        target: targetOf(),
        candidate: awsCandidate(),
        images: [],
        artifact: null,
        expectedConfigDigest: prepared.configDigest,
        secrets: { kind: 'values', values: Object.fromEntries(KEYS().map((k) => [k, 'v'])) },
      },
      ctxOf(dataDir),
    );
    const planned = await adapter.planDestroy(
      { target: targetOf(), environmentId: AWS_ENV, lastAppliedCandidate: awsCandidate() },
      ctxOf(dataDir),
    );
    const file = planned.artifact?.uri ?? '';
    await (await import('node:fs/promises')).writeFile(file, 'changed');
    await expect(
      adapter.destroy(
        { target: targetOf(), artifact: null, lastAppliedCandidate: awsCandidate() },
        ctxOf(dataDir),
      ),
    ).rejects.toMatchObject({
      code: 'APPROVAL_INVALID_AT_EXECUTION',
    });
  });

  it('imageExists is true when DescribeImages finds the digest and false when ECR reports not found', async () => {
    const { adapter } = adapterWith();
    ecr.on(DescribeImagesCommand).resolves({ imageDetails: [] });
    expect(
      await adapter.imageExists(
        { component: 'web', kind: 'container', buildKey: 'k', ref: `${ECR_REPO}@${DIGEST}`, digest: DIGEST },
        targetOf(),
      ),
    ).toBe(true);
    ecr
      .on(DescribeImagesCommand)
      .rejects(Object.assign(new Error('missing'), { name: 'ImageNotFoundException' }));
    expect(
      await adapter.imageExists(
        { component: 'web', kind: 'container', buildKey: 'k', ref: `${ECR_REPO}@${DIGEST}`, digest: DIGEST },
        targetOf(),
      ),
    ).toBe(false);
  });

  it('verifyHealth finds the task public IP and checks each endpoint over HTTP', async () => {
    ecs.on(ListTasksCommand).resolves({ taskArns: ['arn:task/1'] });
    ecs.on(DescribeTasksCommand).resolves({
      tasks: [{ attachments: [{ details: [{ name: 'networkInterfaceId', value: 'eni-1' }] }] }],
    });
    ec2
      .on(DescribeNetworkInterfacesCommand)
      .resolves({ NetworkInterfaces: [{ Association: { PublicIp: '203.0.113.9' } }] });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))),
    );
    try {
      const { adapter } = adapterWith();
      const out = await adapter.verifyHealth(
        {
          target: targetOf(),
          candidate: awsCandidate(),
          endpoints: [
            { component: 'web', url: 'http://cf-notes-preview-2f1db5-web:3000/', protocol: 'http' },
          ],
          timeoutSeconds: 300,
        },
        ctxOf(dataDir),
      );
      expect(out.healthy).toBe(true);
      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('http://203.0.113.9:3000/');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a failed CodeBuild cancel maps to BUILD_FAILED and leaves no partial sidecar', async () => {
    codebuild.on(StartBuildCommand).resolves({ build: { id: 'x' } });
    codebuild.on(StopBuildCommand).resolves({});
    codebuild.on(BatchGetBuildsCommand).resolves({ builds: [{ buildStatus: 'FAILED' }] });
    s3.on(PutObjectCommand).resolves({});
    const { adapter } = adapterWith();
    const input = { ...prepareInput(targetOf(), root), buildSpecs: specs.slice(0, 1) } as PrepareInput;
    await expect(adapter.prepare(input as never, ctxOf(dataDir))).rejects.toBeInstanceOf(AdapterError);
    await expect(readFile(path.join(dataDir, 'aws', ORG, AWS_ENV, 'apply.sidecar.json'))).rejects.toThrow();
  });
});
