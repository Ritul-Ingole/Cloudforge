import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECRClient } from '@aws-sdk/client-ecr';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { mockClient } from 'aws-sdk-client-mock';
import type { AwsAdapterSettings } from '../../src/index.js';
import type { AdapterContext, ProvisionerTarget } from '../../src/index.js';
import type { TerraformCommand } from '../../src/terraform/commands.js';
import type { TerraformRunOptions, TerraformRunResult } from '../../src/terraform/runner.js';
import { AWS_ACCOUNT, AWS_ENV, AWS_ORG, awsTargetConfig } from './helpers.js';

/**
 * Shared harness for the aws adapter tests (CF-084). Every AWS SDK client is mocked with aws-sdk-client-mock, and
 * Terraform is replaced by a stub that records each command. No test reaches AWS or runs Terraform.
 */

export const PASS_PLAN = path.resolve(
  import.meta.dirname,
  '../../../compiler/test/policy/fixtures/aws-plans/pass.json',
);

export const sts = mockClient(STSClient);
export const s3 = mockClient(S3Client);
export const ssm = mockClient(SSMClient);
export const codebuild = mockClient(CodeBuildClient);
export const ecs = mockClient(ECSClient);
export const ec2 = mockClient(EC2Client);
export const ecr = mockClient(ECRClient);
export const tagging = mockClient(ResourceGroupsTaggingAPIClient);

export function resetAllMocks(): void {
  for (const m of [sts, s3, ssm, codebuild, ecs, ec2, ecr, tagging]) m.reset();
}

export const ASSUMED = {
  Credentials: {
    AccessKeyId: 'ASIATESTACCESSKEY',
    SecretAccessKey: 'test-secret-access-key',
    SessionToken: 'test-session-token',
    Expiration: new Date('2030-01-01T00:00:00Z'),
  },
};

/** Stubs STS: AssumeRole returns temporary credentials and GetCallerIdentity reports `account`. */
export function stubSts(account = AWS_ACCOUNT): void {
  sts.on(AssumeRoleCommand).resolves(ASSUMED);
  sts.on(GetCallerIdentityCommand).resolves({ Account: account });
}

export const ORG_ID = AWS_ORG;
export const ENV_ID = AWS_ENV;

export function ctxOf(dataDir: string, operationId = 'op-1'): AdapterContext {
  return {
    organizationId: ORG_ID,
    environmentId: ENV_ID,
    operationId,
    attempt: 1,
    signal: new AbortController().signal,
    isCancelRequested: () => false,
    log: () => Promise.resolve(),
    clock: { now: () => new Date() },
    dataDir,
  };
}

export function targetOf(over: Partial<ProvisionerTarget> = {}): ProvisionerTarget {
  return {
    id: '0193f6a2-0000-7000-8000-0000000000f3',
    name: 'aws-sandbox',
    kind: 'aws',
    config: awsTargetConfig(),
    enabled: true,
    liveEnabled: true,
    ...over,
  };
}

export type Recorded = {
  cmd: TerraformCommand;
  workdir: string;
  planFile: string | undefined;
  operation: string | undefined;
};

/** A Terraform stub: `plan` writes the saved plan bytes, `show-plan` returns the passing fixture. */
export function terraformStub(planBytes: Buffer, recorded: Recorded[]) {
  return async (cmd: TerraformCommand, opts: TerraformRunOptions): Promise<TerraformRunResult> => {
    recorded.push({ cmd, workdir: opts.workdir, planFile: opts.planFile, operation: opts.operation });
    if (cmd === 'plan') await writeFile(path.join(opts.workdir, opts.planFile ?? 'tfplan'), planBytes);
    if (cmd === 'plan-destroy')
      await writeFile(path.join(opts.workdir, opts.planFile ?? 'destroy.tfplan'), planBytes);
    const stdout = cmd === 'show-plan' ? readFileSync(PASS_PLAN, 'utf8') : '';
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

export async function tempDataDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'cf-aws-adapter-'));
}

/** A build context with one file, for a container build. */
export async function snapshotDir(root: string, name: string): Promise<string> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'Dockerfile'), 'FROM scratch\n');
  return dir;
}

/** Module directory with the two modules and a lock file, as the worker's settings point at. */
export async function moduleTree(root: string): Promise<{ modulesDir: string; providerLockFile: string }> {
  const modulesDir = path.join(root, 'modules');
  for (const dir of ['env-base', 'ecs-env-task']) {
    await mkdir(path.join(modulesDir, dir), { recursive: true });
    await writeFile(path.join(modulesDir, dir, 'main.tf'), `# ${dir}\n`);
  }
  const providerLockFile = path.join(root, 'lock.hcl');
  await writeFile(providerLockFile, '# lock\n');
  return { modulesDir, providerLockFile };
}

export function settingsOf(opts: {
  dataDir: string;
  modulesDir: string;
  providerLockFile: string;
  run: AwsAdapterSettings['run'];
  live?: boolean;
  allowedAccounts?: string[];
  allowedRegions?: string[];
}): AwsAdapterSettings {
  return {
    live: {
      enabled: opts.live ?? true,
      allowedAccounts: opts.allowedAccounts ?? [AWS_ACCOUNT],
      allowedRegions: opts.allowedRegions ?? ['ap-south-1'],
    },
    terraformBin: '/nonexistent/terraform',
    dataDir: opts.dataDir,
    modulesDir: opts.modulesDir,
    providerLockFile: opts.providerLockFile,
    postgresBaseImage: `postgres@sha256:${'c'.repeat(64)}`,
    ...(opts.run === undefined ? {} : { run: opts.run }),
    sleep: () => Promise.resolve(),
    pollMs: 0,
    destroyRetries: 2,
    destroyDelayMs: 0,
  };
}

export async function readText(file: string): Promise<string> {
  return readFile(file, 'utf8');
}

export const ECR_REPO = awsTargetConfig().ecrRepositoryUri;
export const DIGEST = `sha256:${'d'.repeat(64)}`;
