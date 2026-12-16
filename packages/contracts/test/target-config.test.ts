import { describe, expect, it } from 'vitest';
import { CreateTargetRequestSchema, TargetConfigSchema, UpdateTargetRequestSchema } from '../src/index.js';

const aws = {
  kind: 'aws',
  accountId: '123456789012',
  region: 'ap-south-1',
  allowedRegions: ['ap-south-1'],
  provisionerRoleArn: 'arn:aws:iam::123456789012:role/p',
  executionRoleArn: 'arn:aws:iam::123456789012:role/e',
  codebuildProjectName: 'cf-build',
  clusterArn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cf',
  vpcId: 'vpc-0123456789abcdef0',
  subnetIds: ['subnet-0123456789abcdef0', 'subnet-0fedcba9876543210'],
  ecrRepositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cf',
  stateBucket: 'cf-state-bucket',
  artifactsBucket: 'cf-artifacts-bucket',
  ssmPrefix: '/cloudforge',
  ingressCidrs: ['203.0.113.7/32'],
};

describe('TargetConfigSchema', () => {
  it('fills the documented defaults for simulated and local_docker', () => {
    expect(TargetConfigSchema.parse({ kind: 'simulated' })).toEqual({
      kind: 'simulated',
      delays: { buildMs: 200, planMs: 100, applyMsPerResource: 100, healthMs: 100 },
      faults: [],
    });
    expect(TargetConfigSchema.parse({ kind: 'local_docker' })).toEqual({
      kind: 'local_docker',
      maxConcurrentApplies: 2,
    });
  });

  it('fills aws defaults and rejects unknown fields on every kind', () => {
    expect(TargetConfigSchema.parse(aws)).toMatchObject({
      allowPublicInternet: false,
      logRetentionDays: 3,
      maxConcurrentApplies: 1,
    });
    for (const config of [{ kind: 'simulated' }, { kind: 'local_docker' }, aws]) {
      expect(TargetConfigSchema.safeParse({ ...config, dockerHost: 'tcp://x:1' }).success).toBe(false);
    }
  });

  it('rejects 0.0.0.0/0 unless allowPublicInternet is true', () => {
    const open = { ...aws, ingressCidrs: ['0.0.0.0/0'] };
    expect(TargetConfigSchema.safeParse(open).success).toBe(false);
    expect(TargetConfigSchema.safeParse({ ...open, allowPublicInternet: true }).success).toBe(true);
  });

  it('enforces the aws field formats', () => {
    for (const bad of [
      { accountId: '1234' },
      { region: 'us-east-1' },
      { ssmPrefix: '/other' },
      { subnetIds: ['subnet-0123456789abcdef0'] },
      { maxConcurrentApplies: 2 },
      { logRetentionDays: 14 },
      { ingressCidrs: ['10.0.0.1'] },
      { ingressCidrs: ['999.0.0.1/32'] },
    ]) {
      expect(TargetConfigSchema.safeParse({ ...aws, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('bounds local_docker concurrency and simulator faults', () => {
    expect(TargetConfigSchema.safeParse({ kind: 'local_docker', maxConcurrentApplies: 5 }).success).toBe(
      false,
    );
    const fault = { point: 'apply', mode: 'fail', times: 1 };
    expect(TargetConfigSchema.safeParse({ kind: 'simulated', faults: [fault] }).success).toBe(true);
    expect(
      TargetConfigSchema.safeParse({ kind: 'simulated', faults: [{ ...fault, mode: 'x' }] }).success,
    ).toBe(false);
  });
});

describe('target request schemas', () => {
  it('requires config.kind to equal kind and a valid name', () => {
    const ok = { name: 'my-target', kind: 'simulated', config: { kind: 'simulated' } };
    expect(CreateTargetRequestSchema.safeParse(ok).success).toBe(true);
    expect(CreateTargetRequestSchema.safeParse({ ...ok, kind: 'aws' }).success).toBe(false);
    expect(CreateTargetRequestSchema.safeParse({ ...ok, name: 'Bad Name' }).success).toBe(false);
  });

  it('does not accept kind or an empty body on update', () => {
    expect(UpdateTargetRequestSchema.safeParse({ kind: 'aws' }).success).toBe(false);
    expect(UpdateTargetRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateTargetRequestSchema.safeParse({ enabled: false }).success).toBe(true);
  });
});
