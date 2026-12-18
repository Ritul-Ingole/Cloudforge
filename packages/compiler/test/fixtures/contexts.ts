import { AwsTargetConfigSchema, DEFAULT_ORG_POLICY, TargetConfigSchema } from '@cloudforge/contracts';
import type { TargetKind } from '@cloudforge/contracts';
import { canonicalJson, sha256Hex } from '@cloudforge/core';
import type { NormalizedSpec } from '@cloudforge/spec';
import { MODULE_CATALOG } from '../../src/catalog/catalog.js';
import { pricingFor } from '../../src/cost/pricing.js';
import type { CompileInput } from '../../src/types.js';
import { fixtureSpec } from '../stages/helpers.js';

/**
 * Fixed, synthetic contexts of the golden plans (COMPILER section 14, CF-040). Only made-up IDs, the
 * documentation-range IP 203.0.113.4 and the fake account 111111111111 appear here.
 */
export const GOLDEN_ORGANIZATION_ID = '0193f6a2-0000-7000-8000-000000000001';
export const GOLDEN_ENVIRONMENT = { id: '0193f6a2-0000-7000-8000-0000000000e1', name: 'notes-preview' };
export const GOLDEN_COMMIT_SHA = '4f2c9e1a7b3d5f60718293a4b5c6d7e8f9012345';
export const GOLDEN_SECRET_NAMES = ['demo-api-token'];

const awsConfig = () =>
  AwsTargetConfigSchema.parse({
    kind: 'aws',
    accountId: '111111111111',
    region: 'ap-south-1',
    allowedRegions: ['ap-south-1'],
    provisionerRoleArn: 'arn:aws:iam::111111111111:role/cf-provisioner',
    executionRoleArn: 'arn:aws:iam::111111111111:role/cf-execution',
    codebuildProjectName: 'cf-build',
    clusterArn: 'arn:aws:ecs:ap-south-1:111111111111:cluster/cf',
    vpcId: 'vpc-0123456789abcdef0',
    subnetIds: ['subnet-01234567', 'subnet-89abcdef'],
    ecrRepositoryUri: '111111111111.dkr.ecr.ap-south-1.amazonaws.com/cloudforge-env',
    stateBucket: 'cf-state-bucket',
    artifactsBucket: 'cf-artifacts-bucket',
    ssmPrefix: '/cloudforge',
    ingressCidrs: ['203.0.113.4/32'],
  });

/** The three golden targets, by the target name that specs use. */
export const GOLDEN_TARGETS: Record<
  string,
  { kind: TargetKind; id: string; make: () => CompileInput['target']['config'] }
> = {
  sim: {
    kind: 'simulated',
    id: '0193f6a2-0000-7000-8000-0000000000f1',
    make: () => TargetConfigSchema.parse({ kind: 'simulated' }),
  },
  local: {
    kind: 'local_docker',
    id: '0193f6a2-0000-7000-8000-0000000000f2',
    make: () => TargetConfigSchema.parse({ kind: 'local_docker' }),
  },
  'aws-sandbox': { kind: 'aws', id: '0193f6a2-0000-7000-8000-0000000000f3', make: awsConfig },
};

/** `sha256Hex(canonicalJson(normalized))`, computed by the caller (ENV_SPEC section 6). */
export const specDigestOf = (spec: NormalizedSpec): string => sha256Hex(canonicalJson(spec));

/**
 * The golden compile input for a normalized spec: the target is chosen by `spec.target`; the catalog is the
 * real MODULE_CATALOG and the pricing is the committed catalog of the target (`pricingFor`).
 */
export function goldenInput(spec: NormalizedSpec, over: Partial<CompileInput> = {}): CompileInput {
  const target = GOLDEN_TARGETS[spec.target];
  if (target === undefined) throw new Error(`no golden target for "${spec.target}"`);
  return {
    organizationId: GOLDEN_ORGANIZATION_ID,
    environment: GOLDEN_ENVIRONMENT,
    action: 'create',
    spec,
    specDigest: specDigestOf(spec),
    commitSha: GOLDEN_COMMIT_SHA,
    target: {
      id: target.id,
      name: spec.target,
      kind: target.kind,
      enabled: true,
      configVersion: 1,
      config: target.make(),
    },
    orgPolicy: { version: 1, settings: DEFAULT_ORG_POLICY },
    availableSecretNames: GOLDEN_SECRET_NAMES,
    repositoryTrustedForBuild: true,
    requestedProfile: 'minimal-cost',
    catalog: MODULE_CATALOG,
    pricing: pricingFor(target.kind, spec.region),
    ...over,
  };
}

/** One golden: a fixture, the profile requested, and the file name (without `.plan.json`). */
export type GoldenCase = { name: string; fixture: string; requestedProfile: 'minimal-cost' | 'balanced' };

export const GOLDEN_CASES: readonly GoldenCase[] = [
  { name: 'notes-aws', fixture: 'notes-aws.yaml', requestedProfile: 'minimal-cost' },
  { name: 'notes-aws-too-cheap', fixture: 'notes-aws-too-cheap.yaml', requestedProfile: 'minimal-cost' },
  { name: 'notes-aws.balanced', fixture: 'notes-aws.yaml', requestedProfile: 'balanced' },
  { name: 'notes-local', fixture: 'notes-local.yaml', requestedProfile: 'minimal-cost' },
  { name: 'notes-sim', fixture: 'notes-sim.yaml', requestedProfile: 'minimal-cost' },
  { name: 'secret-literal', fixture: 'secret-literal.yaml', requestedProfile: 'minimal-cost' },
];

export const goldenCaseInput = (c: GoldenCase): CompileInput =>
  goldenInput(fixtureSpec(c.fixture), { requestedProfile: c.requestedProfile });
