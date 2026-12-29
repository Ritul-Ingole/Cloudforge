import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLogger, sha256Hex } from '@cloudforge/core';
import {
  DescribeSecurityGroupRulesCommand,
  DescribeSecurityGroupsCommand,
  DescribeNetworkInterfacesCommand,
  EC2Client,
} from '@aws-sdk/client-ec2';
import { BatchGetBuildsCommand, CodeBuildClient, StartBuildCommand } from '@aws-sdk/client-codebuild';
import {
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
} from '@aws-sdk/client-ecs';
import { DescribeLogGroupsCommand, CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  AddTagsToResourceCommand,
  DeleteParametersCommand,
  PutParameterCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import {
  GetResourcesCommand,
  ResourceGroupsTaggingAPIClient,
} from '@aws-sdk/client-resource-groups-tagging-api';
import { mockClient } from 'aws-sdk-client-mock';
import {
  createAwsAdapter,
  createAwsClients,
  createBaseStsClient,
  createProvisionerRegistry,
} from '@cloudforge/provisioner';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import { createRegistry } from '../src/handlers/registry.js';
import { createRelay } from '../src/relay/relay.js';
import { setupLifecycle } from './api-harness.js';
import { createHarness, until } from './helpers.js';

/**
 * CF-084 reopen item 7: the real worker handlers (prepare, approve, apply, destroy) on an aws target, with every AWS
 * client mocked and Terraform replaced by a stub that writes the plan. The environment must end `ready` with a URL,
 * then `deleted`. No AWS account is contacted.
 */

const FIXTURE_ORG = '0193f6a2-0000-7000-8000-000000000001';
const FIXTURE_ENV = '0193f6a2-0000-7000-8000-0000000000e1';
const ACCOUNT = '123456789012';
const PASS_PLAN = path.resolve(
  import.meta.dirname,
  '../../../packages/compiler/test/policy/fixtures/aws-plans/pass.json',
);

const sts = mockClient(STSClient);
const cb = mockClient(CodeBuildClient);
const s3 = mockClient(S3Client);
const ssm = mockClient(SSMClient);
const ecs = mockClient(ECSClient);
const ec2 = mockClient(EC2Client);
const logs = mockClient(CloudWatchLogsClient);
const tags = mockClient(ResourceGroupsTaggingAPIClient);

const lc = await setupLifecycle('wk-aws-life');
const { r, t, db } = lc;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });
const dataDir = await mkdtemp(path.join(tmpdir(), 'cf-aws-life-'));

/** What the mocked AWS account holds right now. Apply adds the environment's resources; destroy removes them. */
let present = false;
/** Polls for the task's public IP that answer "no task yet" after apply, as a real task starting up does. */
let noIpPolls = 0;
let envId = '';
let prefix = '';
let stored = new Map<string, Buffer>();
const digest = `sha256:${'f'.repeat(64)}`;

const arns = () => ({
  sg: `arn:aws:ec2:ap-south-1:${ACCOUNT}:security-group/sg-0123456789abcdef0`,
  rule: `arn:aws:ec2:ap-south-1:${ACCOUNT}:security-group-rule/sgr-0123456789abcdef0`,
  service: `arn:aws:ecs:ap-south-1:${ACCOUNT}:service/cloudforge-sandbox/${prefix}`,
  taskDef: `arn:aws:ecs:ap-south-1:${ACCOUNT}:task-definition/${prefix}:1`,
  logGroup: `arn:aws:logs:ap-south-1:${ACCOUNT}:log-group:/cloudforge/${prefix}:*`,
  task: `arn:aws:ecs:ap-south-1:${ACCOUNT}:task/cloudforge-sandbox/0123456789abcdef`,
});

function stubAws(): void {
  sts.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: 'ASIALIFE',
      SecretAccessKey: 'life-secret',
      SessionToken: 'life-token',
      Expiration: new Date('2030-01-01'),
    },
  });
  sts.on(GetCallerIdentityCommand).resolves({ Account: ACCOUNT });
  cb.on(StartBuildCommand).callsFake(() => {
    return Promise.resolve({ build: { id: `build-${String(Math.random()).slice(2, 8)}` } });
  });
  cb.on(BatchGetBuildsCommand).resolves({
    builds: [
      { buildStatus: 'SUCCEEDED', exportedEnvironmentVariables: [{ name: 'IMAGE_DIGEST', value: digest }] },
    ],
  });
  s3.on(PutObjectCommand).callsFake((input: { Key?: string; Body?: unknown }) => {
    stored.set(String(input.Key), Buffer.from(input.Body as Buffer));
    return Promise.resolve({});
  });
  s3.on(GetObjectCommand).callsFake((input: { Key?: string }) => {
    const body = stored.get(String(input.Key));
    return Promise.resolve({
      Body: { transformToByteArray: () => Promise.resolve(new Uint8Array(body ?? Buffer.alloc(0))) } as never,
    });
  });
  ssm.on(PutParameterCommand).resolves({});
  ssm.on(AddTagsToResourceCommand).resolves({});
  ssm.on(DeleteParametersCommand).resolves({});
  tags.on(GetResourcesCommand).callsFake(() => {
    const a = arns();
    const env = { Key: 'cloudforge.env', Value: envId };
    const list = present
      ? [
          { ResourceARN: a.sg, Tags: [env] },
          { ResourceARN: a.rule, Tags: [env, { Key: 'cloudforge.component', Value: 'web' }] },
          { ResourceARN: a.service, Tags: [env] },
          { ResourceARN: a.taskDef, Tags: [env] },
          { ResourceARN: a.logGroup, Tags: [env] },
        ]
      : [];
    return Promise.resolve({ ResourceTagMappingList: list });
  });
  ec2
    .on(DescribeSecurityGroupsCommand)
    .callsFake(() =>
      Promise.resolve({ SecurityGroups: present ? [{ GroupId: 'sg-0123456789abcdef0' }] : [] }),
    );
  ec2.on(DescribeSecurityGroupRulesCommand).callsFake(() =>
    Promise.resolve({
      SecurityGroupRules: present ? [{ IsEgress: false, CidrIpv4: '203.0.113.4/32', FromPort: 3000 }] : [],
    }),
  );
  ec2
    .on(DescribeNetworkInterfacesCommand)
    .resolves({ NetworkInterfaces: [{ Association: { PublicIp: '203.0.113.9' } }] });
  ecs
    .on(DescribeServicesCommand)
    .callsFake(() => Promise.resolve({ services: present ? [{ status: 'ACTIVE' }] : [] }));
  ecs
    .on(DescribeTaskDefinitionCommand)
    .callsFake(() => Promise.resolve({ taskDefinition: { status: present ? 'ACTIVE' : 'INACTIVE' } }));
  ecs.on(ListTasksCommand).callsFake(() => {
    if (present && noIpPolls > 0) {
      noIpPolls -= 1;
      return Promise.resolve({ taskArns: [] });
    }
    return Promise.resolve({ taskArns: present ? [arns().task] : [] });
  });
  ecs
    .on(DescribeTasksCommand)
    .resolves({ tasks: [{ attachments: [{ details: [{ name: 'networkInterfaceId', value: 'eni-1' }] }] }] });
  logs
    .on(DescribeLogGroupsCommand)
    .callsFake(() =>
      Promise.resolve({ logGroups: present ? [{ logGroupName: `/cloudforge/${prefix}` }] : [] }),
    );
}

/** Terraform stand-in: plan writes the saved plan; apply-plan changes what the mocked account holds. */
const terraform = async (cmd: string, opts: { workdir: string; planFile?: string; operation?: string }) => {
  if (cmd === 'plan')
    await (await import('node:fs/promises')).writeFile(path.join(opts.workdir, 'tfplan'), 'plan-bytes');
  if (cmd === 'plan-destroy')
    await (
      await import('node:fs/promises')
    ).writeFile(path.join(opts.workdir, 'destroy.tfplan'), 'destroy-bytes');
  if (cmd === 'apply-plan') {
    present = opts.operation !== 'destroy';
    noIpPolls = 3;
  }
  let stdout = '';
  if (cmd === 'show-plan') {
    // The fixture plan carries fixed ids; the worker plan has this environment's ids.
    const doc = JSON.parse(
      readFileSync(PASS_PLAN, 'utf8').replaceAll(FIXTURE_ENV, envId).replaceAll(FIXTURE_ORG, t.org.id),
    ) as {
      resource_changes: { change: { actions: string[]; before: unknown; after: unknown } }[];
    };
    // A destroy plan deletes: each change keeps its prior state (the tags) and has no after state.
    if (opts.planFile === 'destroy.tfplan') {
      for (const rc of doc.resource_changes) {
        rc.change.before = rc.change.after;
        rc.change.after = null;
        rc.change.actions = ['delete'];
      }
    }
    stdout = JSON.stringify(doc);
  }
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

const stops: (() => Promise<void>)[] = [];
function startWorker(): void {
  const queue = h.resetQueue();
  const relay = createRelay({ db: h.db, queue, clock: h.clock, logger: h.deps.logger, intervalMs: 20 });
  const consumer = createConsumer(h.deps, createRegistry('production'));
  relay.start();
  consumer.start();
  stops.push(async () => {
    await relay.stop();
    await consumer.stop({ graceSeconds: 2 });
  });
}
const stopWorkers = async (): Promise<void> => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
};

beforeEach(async () => {
  h.clock.set(new Date());
  // Errors go to the test output, so an unexpected failure in a handler is visible.
  h.deps.logger = createLogger({ service: 'worker', level: 'error' });
  present = false;
  noIpPolls = 0;
  stored = new Map();
  stubAws();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))),
  );
  // The stored aws config, with the ingress CIDR that matches the plan fixture (web on 203.0.113.4/32).
  const row = await db.deploymentTarget.findUniqueOrThrow({ where: { id: lc.aws.id } });
  await db.deploymentTarget.update({
    where: { id: lc.aws.id },
    data: {
      liveEnabled: true,
      config: { ...(row.config as object), ingressCidrs: ['203.0.113.4/32'] },
    },
  });
  h.deps.adapters = {
    ...createProvisionerRegistry(),
    aws: createAwsAdapter({
      live: { enabled: true, allowedAccounts: [ACCOUNT], allowedRegions: ['ap-south-1'] },
      terraformBin: 'terraform',
      dataDir,
      modulesDir: path.resolve('infra/modules/aws'),
      providerLockFile: path.resolve('infra/provider-locks/aws/.terraform.lock.hcl'),
      postgresBaseImage: `postgres@sha256:${'c'.repeat(64)}`,
      clientsFactory: createAwsClients,
      baseSts: createBaseStsClient,
      run: terraform,
      sleep: () => Promise.resolve(),
      now: () => Date.now(),
      pollMs: 0,
      destroyRetries: 1,
      destroyDelayMs: 0,
    }),
  };
});

afterEach(async () => {
  await stopWorkers();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await stopWorkers();
  await h.close();
  await r.close();
});

describe('CF-084 reopen 7: aws lifecycle through the real worker handlers', () => {
  it('prepare, approve and apply end ready with a URL; destroy ends deleted', async () => {
    const spec = await lc.createSpec('notes-aws.yaml');
    const env = await lc.createEnvironment(spec.specId);
    envId = env.id;
    // The compiler's naming rule: cf-<name, at most 24 characters>-<first 6 hex of sha256(environment id)>.
    prefix = `cf-${env.name.slice(0, 24).replace(/-+$/, '')}-${sha256Hex(envId).slice(0, 6)}`;

    const planRes = await t.developer.agent.call('post', r.orgPath(`/environments/${envId}/plans`), {});
    expect(planRes.status, JSON.stringify(planRes.body)).toBe(201);
    const planId = (planRes.body as { id: string }).id;
    startWorker();
    try {
      await until(
        async () =>
          (await db.plan.findUniqueOrThrow({ where: { id: planId } })).status === 'awaiting_approval',
        30_000,
      );
    } catch (err) {
      const p = await db.plan.findUniqueOrThrow({ where: { id: planId } });
      const ops = await db.operation.findMany({ where: { planId } });
      throw new Error(
        `plan ${p.status} ${JSON.stringify(ops.map((o) => [o.type, o.status, o.failureCode, o.failureMessage]))} ${String(err)}`,
        { cause: err },
      );
    }
    await stopWorkers();
    const exec = await db.executionPlan.findFirstOrThrow({ where: { planId } });

    // Live AWS approval is an owner permission (plans.approve_aws); developers never hold it.
    const approval = await t.owner.agent.call('post', r.orgPath(`/plans/${planId}/approvals`), {
      executionPlanDigest: exec.executionPlanDigest,
      acknowledgedCostUsdPerHour: '10',
      applyImmediately: true,
    });
    expect(approval.status, JSON.stringify(approval.body)).toBe(201);

    startWorker();
    try {
      await until(
        async () => (await db.environment.findUniqueOrThrow({ where: { id: envId } })).status === 'ready',
        60_000,
      );
    } catch (err) {
      const e = await db.environment.findUniqueOrThrow({ where: { id: envId } });
      const ops = await db.operation.findMany({ where: { environmentId: envId } });
      throw new Error(
        `env ${e.status} ${JSON.stringify(ops.map((o) => [o.type, o.status, o.failureCode, o.failureMessage]))} ${String(err)}`,
        { cause: err },
      );
    }
    await stopWorkers();
    const ready = await db.environment.findUniqueOrThrow({ where: { id: envId } });
    const endpoints = ready.endpoints as { component: string; url: string }[];
    expect(endpoints).toEqual([{ component: 'web', url: 'http://203.0.113.9:3000', protocol: 'http' }]);

    const del = await t.developer.agent.call('delete', r.orgPath(`/environments/${envId}`));
    expect(del.status).toBe(202);
    startWorker();
    try {
      await until(
        async () => (await db.environment.findUniqueOrThrow({ where: { id: envId } })).status === 'deleted',
        60_000,
      );
    } catch (err) {
      const e = await db.environment.findUniqueOrThrow({ where: { id: envId } });
      const ops = await db.operation.findMany({ where: { environmentId: envId } });
      throw new Error(
        `destroy: env ${e.status} ${JSON.stringify(ops.map((o) => [o.type, o.status, o.failureCode, o.failureMessage]))} ${String(err)}`,
        { cause: err },
      );
    }
    await stopWorkers();
    expect(present).toBe(false);
    expect(ssm.commandCalls(DeleteParametersCommand).length).toBeGreaterThan(0);
  }, 180_000);
});
