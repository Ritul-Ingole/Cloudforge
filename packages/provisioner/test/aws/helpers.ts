import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MODULE_CATALOG, compile, pricingFor } from '@cloudforge/compiler';
import type { Candidate } from '@cloudforge/compiler';
import { AwsTargetConfigSchema, DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import type { TargetConfig } from '@cloudforge/contracts';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import { ssmParameterName } from '../../src/aws/ssm-names.js';
import type { AwsGenerateInput } from '../../src/aws/generate.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

export const AWS_ORG = '0193f6a2-0000-7000-8000-000000000001';
export const AWS_ENV = '0193f6a2-0000-7000-8000-0000000000e1';
export const AWS_ACCOUNT = '123456789012';
export const AWS_ECR = `${AWS_ACCOUNT}.dkr.ecr.ap-south-1.amazonaws.com/cloudforge-env`;

export type AwsTargetConfig = Extract<TargetConfig, { kind: 'aws' }>;

export function awsTargetConfig(over: Record<string, unknown> = {}): AwsTargetConfig {
  return AwsTargetConfigSchema.parse({
    kind: 'aws',
    accountId: AWS_ACCOUNT,
    region: 'ap-south-1',
    allowedRegions: ['ap-south-1'],
    provisionerRoleArn: `arn:aws:iam::${AWS_ACCOUNT}:role/cloudforge-provisioner`,
    executionRoleArn: `arn:aws:iam::${AWS_ACCOUNT}:role/cloudforge-ecs-execution`,
    codebuildProjectName: 'cloudforge-builder',
    clusterArn: `arn:aws:ecs:ap-south-1:${AWS_ACCOUNT}:cluster/cloudforge-sandbox`,
    vpcId: 'vpc-0123456789abcdef0',
    subnetIds: ['subnet-01234567', 'subnet-89abcdef'],
    ecrRepositoryUri: AWS_ECR,
    stateBucket: `cloudforge-state-${AWS_ACCOUNT}-aps1`,
    artifactsBucket: `cloudforge-artifacts-${AWS_ACCOUNT}-aps1`,
    ssmPrefix: '/cloudforge',
    ingressCidrs: ['203.0.113.4/32'],
    allowPublicInternet: false,
    logRetentionDays: 3,
    maxConcurrentApplies: 1,
    ...over,
  });
}

/** notes-aws compiled for the aws target. The spec, cost and policy come from the real pipeline. */
export function awsCandidate(config: AwsTargetConfig = awsTargetConfig()): Candidate {
  const parsed = parseSpecYaml(readFileSync(path.join(REPO_ROOT, 'fixtures/specs/notes-aws.yaml'), 'utf8'));
  if (!parsed.ok) throw new Error(`notes-aws is invalid: ${JSON.stringify(parsed.issues)}`);
  const spec = normalizeSpec(parsed.spec);
  const result = compile({
    organizationId: AWS_ORG,
    environment: { id: AWS_ENV, name: 'notes-preview' },
    action: 'create',
    spec,
    specDigest: 'a'.repeat(64),
    commitSha: 'b'.repeat(40),
    target: {
      id: '0193f6a2-0000-7000-8000-0000000000f3',
      name: spec.target,
      kind: 'aws',
      enabled: true,
      configVersion: 1,
      config,
    },
    orgPolicy: { version: 1, settings: DEFAULT_ORG_POLICY },
    availableSecretNames: [],
    repositoryTrustedForBuild: true,
    requestedProfile: 'minimal-cost',
    catalog: MODULE_CATALOG,
    pricing: pricingFor('aws', spec.region),
  });
  if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues)}`);
  return result.document.selected;
}

/** Every secret key the task module reads, with its SSM parameter ARN (names only, no values). */
export function ssmArnsFor(candidate: Candidate, envId: string = AWS_ENV): Record<string, string> {
  const task = candidate.ir.moduleInstances.find((i) => i.instance === 'task');
  const containers = (task?.inputs.containers ?? []) as { secrets: { secretKey: string }[] }[];
  const out: Record<string, string> = {};
  for (const container of containers) {
    for (const secret of container.secrets) {
      out[secret.secretKey] =
        `arn:aws:ssm:ap-south-1:${AWS_ACCOUNT}:parameter${ssmParameterName(envId, secret.secretKey)}`;
    }
  }
  return out;
}

/** Image digests for every build and Postgres component of notes-aws, in the ECR repository. */
export function awsImages(): Record<string, string> {
  const digest = (c: string) => `${AWS_ECR}@sha256:${c.repeat(64)}`;
  return { web: digest('1'), api: digest('2'), db: digest('3') };
}

export function awsInput(candidate: Candidate, over: Partial<AwsGenerateInput> = {}): AwsGenerateInput {
  return {
    candidate,
    target: { kind: 'aws', config: awsTargetConfig() },
    images: awsImages(),
    ssmArns: ssmArnsFor(candidate),
    stateKey: `envs/${AWS_ORG}/${AWS_ENV}/terraform.tfstate`,
    modulesDir: './modules',
    ...over,
  };
}
