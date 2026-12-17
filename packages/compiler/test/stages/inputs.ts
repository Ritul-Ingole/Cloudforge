import { AwsTargetConfigSchema, DEFAULT_ORG_POLICY, TargetConfigSchema } from '@cloudforge/contracts';
import type { TargetKind } from '@cloudforge/contracts';
import type { NormalizedSpec } from '@cloudforge/spec';
import { MODULE_CATALOG } from '../../src/index.js';
import { PLANNING_PROFILES } from '../../src/profiles.js';
import { buildCandidateShell } from '../../src/stages/candidates.js';
import { expandStage } from '../../src/stages/expand.js';
import { resolveStage } from '../../src/stages/resolve.js';
import type { CompileInput, EnvironmentIR } from '../../src/types.js';

export const ENV = { id: '0193f6a2-0000-7000-8000-0000000000e1', name: 'notes-preview' };
export const ORG_ID = '0193f6a2-0000-7000-8000-000000000001';

/** A made-up AWS target configuration (no real account, role or bucket). */
export function awsConfig(ingressCidrs: string[] = ['203.0.113.4/32']) {
  return AwsTargetConfigSchema.parse({
    kind: 'aws',
    accountId: '123456789012',
    region: 'ap-south-1',
    allowedRegions: ['ap-south-1'],
    provisionerRoleArn: 'arn:aws:iam::123456789012:role/cf-provisioner',
    executionRoleArn: 'arn:aws:iam::123456789012:role/cf-execution',
    codebuildProjectName: 'cf-build',
    clusterArn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cf',
    vpcId: 'vpc-0123456789abcdef0',
    subnetIds: ['subnet-01234567', 'subnet-89abcdef'],
    ecrRepositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cloudforge-env',
    stateBucket: 'cf-state-bucket',
    artifactsBucket: 'cf-artifacts-bucket',
    ssmPrefix: '/cloudforge',
    ingressCidrs,
  });
}

export function compileInput(
  spec: NormalizedSpec,
  kind: TargetKind,
  over: Partial<CompileInput> = {},
): CompileInput {
  return {
    organizationId: ORG_ID,
    environment: ENV,
    action: 'create',
    spec,
    specDigest: 'a'.repeat(64),
    commitSha: 'b'.repeat(40),
    target: {
      id: '0193f6a2-0000-7000-8000-0000000000f1',
      name: spec.target,
      kind,
      enabled: true,
      configVersion: 1,
      config: kind === 'aws' ? awsConfig() : TargetConfigSchema.parse({ kind }),
    },
    orgPolicy: { version: 1, settings: DEFAULT_ORG_POLICY },
    availableSecretNames: [],
    repositoryTrustedForBuild: true,
    requestedProfile: 'minimal-cost',
    catalog: MODULE_CATALOG,
    pricing: null,
    ...over,
  };
}

/** Runs stages 3, 5 and 6 and returns the IR or throws with the issues. */
export function expandIr(
  input: CompileInput,
  profileId: 'minimal-cost' | 'balanced' = 'minimal-cost',
): EnvironmentIR {
  const resolved = resolveStage(input.spec);
  if (!resolved.ok) throw new Error(`resolve: ${JSON.stringify(resolved.issues)}`);
  const profile = PLANNING_PROFILES.find((p) => p.id === profileId);
  if (profile === undefined) throw new Error('unknown profile');
  const shell = buildCandidateShell(profile, input.spec, input.target.kind);
  if ('issues' in shell) throw new Error(`shell: ${JSON.stringify(shell.issues)}`);
  const expanded = expandStage(input, resolved.graph, shell);
  if (!expanded.ok) throw new Error(`expand: ${JSON.stringify(expanded.issues)}`);
  return expanded.ir;
}
