import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_ORG_POLICY, TargetConfigSchema } from '@cloudforge/contracts';
import { compile } from '@cloudforge/compiler';
import { isAppError } from '@cloudforge/core';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import { describe, expect, it } from 'vitest';
import { assembleCompileInput } from '../src/services/compile-context.js';
import type { CompileParts } from '../src/services/compile-context.js';
import { infeasibleCode, rejectionOf } from '../src/services/plans.js';

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/specs');
const COMMIT = 'a'.repeat(40);

function spec(file: string) {
  const parsed = parseSpecYaml(readFileSync(path.join(FIXTURES, file), 'utf8'));
  if (!parsed.ok) throw new Error(`fixture ${file} is invalid`);
  return normalizeSpec(parsed.spec);
}

const SIM = TargetConfigSchema.parse({ kind: 'simulated', faults: [] });
const AWS = TargetConfigSchema.parse({
  kind: 'aws',
  accountId: '123456789012',
  region: 'ap-south-1',
  allowedRegions: ['ap-south-1'],
  provisionerRoleArn: 'arn:aws:iam::123456789012:role/cf-provisioner',
  executionRoleArn: 'arn:aws:iam::123456789012:role/cf-execution',
  codebuildProjectName: 'cf-build',
  clusterArn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cf',
  vpcId: 'vpc-0123456789abcdef0',
  subnetIds: ['subnet-0123456789abcdef0', 'subnet-0fedcba9876543210'],
  ecrRepositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cf',
  stateBucket: 'cf-state-bucket',
  artifactsBucket: 'cf-artifacts-bucket',
  ssmPrefix: '/cloudforge',
  ingressCidrs: ['203.0.113.7/32'],
  allowPublicInternet: false,
  logRetentionDays: 3,
  maxConcurrentApplies: 1,
});

function parts(file: string, o: Partial<CompileParts> = {}): CompileParts {
  const aws = file.startsWith('notes-aws');
  return {
    organizationId: '0197a1b2-0000-7000-8000-000000000001',
    environment: { id: '0197a1b2-0000-7000-8000-000000000002', name: 'preview' },
    action: 'create',
    spec: spec(file),
    commitSha: COMMIT,
    target: {
      id: '0197a1b2-0000-7000-8000-000000000003',
      name: aws ? 'aws-sandbox' : 'sim',
      kind: aws ? 'aws' : 'simulated',
      enabled: true,
      configVersion: 1,
      config: aws ? AWS : SIM,
    },
    orgPolicy: { version: 1, settings: DEFAULT_ORG_POLICY },
    secretNames: [],
    repositoryTrustedForBuild: true,
    requestedProfile: undefined,
    ...o,
  };
}

describe('assembleCompileInput', () => {
  it('sorts secret names by code point and gives the same input and digest for any order', () => {
    const a = assembleCompileInput(
      parts('notes-sim.yaml', { secretNames: ['zeta', 'alpha', 'Mid', 'beta'] }),
    );
    const b = assembleCompileInput(
      parts('notes-sim.yaml', { secretNames: ['beta', 'Mid', 'zeta', 'alpha'] }),
    );
    expect(a.availableSecretNames).toEqual(['Mid', 'alpha', 'beta', 'zeta']);
    expect(a).toEqual(b);
    const first = compile(a);
    const second = compile(b);
    expect(first.ok && second.ok).toBe(true);
    expect(first.ok && first.planDigest).toBe(second.ok && second.planDigest);
    expect(first.ok && first.planDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('defaults the profile from the spec, takes the pricing for the target and the spec digest from the spec', () => {
    const sim = assembleCompileInput(parts('notes-sim.yaml'));
    expect(sim.requestedProfile).toBe(sim.spec.planningProfile);
    expect(sim.pricing?.targetKind).toBe('local');
    expect(sim.specDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(
      assembleCompileInput(parts('notes-sim.yaml', { requestedProfile: 'balanced' })).requestedProfile,
    ).toBe('balanced');
    expect(assembleCompileInput(parts('notes-aws.yaml')).pricing?.targetKind).toBe('aws');
  });
});

describe('infeasibleCode', () => {
  it.each([
    [[], 'PLAN_INFEASIBLE'],
    [['P-COST-KNOWN'], 'COST_UNKNOWN'],
    [['P-COST-HOURLY-MAX'], 'PLAN_INFEASIBLE'],
    [['P-COST-HOURLY-MAX', 'P-COST-TOTAL-MAX'], 'PLAN_INFEASIBLE'],
    [['P-COST-KNOWN', 'P-COST-HOURLY-MAX'], 'POLICY_DENIED'],
    [['P-NO-PUBLIC'], 'POLICY_DENIED'],
    [['P-COST-HOURLY-MAX', 'P-NO-PUBLIC'], 'POLICY_DENIED'],
    [['P-COST-KNOWN', 'P-NO-PUBLIC'], 'POLICY_DENIED'],
  ] as const)('%j gives %s', (denies, code) => {
    expect(infeasibleCode(denies)).toBe(code);
  });
});

describe('rejectionOf', () => {
  const PLAN_ID = '0197a1b2-0000-7000-8000-0000000000aa';

  it('maps a stage failure to COMPILE_FAILED with the plan.rejected detail first', () => {
    // The spec names target "sim" but the environment's target is called "other".
    const base = parts('notes-sim.yaml');
    const result = compile(assembleCompileInput({ ...base, target: { ...base.target, name: 'other' } }));
    expect(result.ok).toBe(false);
    const err = rejectionOf(result, PLAN_ID);
    expect(isAppError(err) && err.code).toBe('COMPILE_FAILED');
    expect(err.details[0]).toEqual({
      code: 'plan.rejected',
      message: 'The plan was rejected and stored for review.',
      meta: { planId: PLAN_ID },
    });
    expect(err.details.map((d) => d.code)).toContain('compile.target_mismatch');
  });

  it('maps a cost-limit failure to PLAN_INFEASIBLE and lists the denying rules after the issues', () => {
    const result = compile(assembleCompileInput(parts('notes-aws-too-cheap.yaml')));
    expect(result.ok && result.status).toBe('infeasible');
    const err = rejectionOf(result, PLAN_ID);
    expect(err.code).toBe('PLAN_INFEASIBLE');
    expect(err.details[0]?.meta).toEqual({ planId: PLAN_ID });
    expect(err.details.map((d) => d.code)).toContain('P-COST-HOURLY-MAX');
  });

  it('keeps only primitive meta values', () => {
    const base = parts('notes-sim.yaml');
    const result = compile(assembleCompileInput({ ...base, target: { ...base.target, name: 'other' } }));
    const err = rejectionOf(result, PLAN_ID);
    for (const detail of err.details) {
      for (const value of Object.values(detail.meta ?? {})) {
        expect(['string', 'number', 'boolean'].includes(typeof value) || value === null).toBe(true);
      }
    }
  });
});
