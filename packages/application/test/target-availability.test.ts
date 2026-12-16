import type { TargetConfig } from '@cloudforge/contracts';
import { TargetConfigSchema } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { createTargetAvailabilityProbe } from '../src/services/target-availability.js';

const aws = (accountId = '123456789012'): TargetConfig =>
  TargetConfigSchema.parse({
    kind: 'aws',
    accountId,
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
  });
const sim = TargetConfigSchema.parse({ kind: 'simulated' });
const docker = TargetConfigSchema.parse({ kind: 'local_docker' });

const probe = (localDockerEnabled: boolean, accounts: string[] = ['123456789012']) =>
  createTargetAvailabilityProbe({
    localDockerEnabled,
    aws: { allowedAccountIds: accounts, allowedRegions: ['ap-south-1'] },
  });

describe('target availability probe', () => {
  const rows = [
    {
      name: 'simulated',
      probe: probe(false),
      target: { kind: 'simulated' as const, config: sim, liveEnabled: false },
      expected: { status: 'available', reason: null },
    },
    {
      name: 'local_docker with LOCAL_DOCKER_ENABLED=true',
      probe: probe(true),
      target: { kind: 'local_docker' as const, config: docker, liveEnabled: false },
      expected: { status: 'unknown', reason: 'checked by worker at execution' },
    },
    {
      name: 'local_docker with LOCAL_DOCKER_ENABLED=false',
      probe: probe(false),
      target: { kind: 'local_docker' as const, config: docker, liveEnabled: false },
      expected: { status: 'unavailable', reason: 'local Docker disabled in this deployment' },
    },
    {
      name: 'aws not live-enabled',
      probe: probe(false),
      target: { kind: 'aws' as const, config: aws(), liveEnabled: false },
      expected: { status: 'unavailable', reason: 'live AWS not enabled' },
    },
    {
      name: 'aws live-enabled but account not allowed',
      probe: probe(false, ['999999999999']),
      target: { kind: 'aws' as const, config: aws(), liveEnabled: true },
      expected: { status: 'unavailable', reason: 'live AWS not enabled' },
    },
    {
      name: 'aws live-enabled with no allowed accounts configured',
      probe: probe(false, []),
      target: { kind: 'aws' as const, config: aws(), liveEnabled: true },
      expected: { status: 'unavailable', reason: 'live AWS not enabled' },
    },
    {
      name: 'aws fully allowed',
      probe: probe(false),
      target: { kind: 'aws' as const, config: aws(), liveEnabled: true },
      expected: { status: 'unknown', reason: 'verified by worker live guard' },
    },
  ];

  it.each(rows)('reports $name', async ({ probe: p, target, expected }) => {
    expect(await p.check(target)).toEqual(expected);
  });
});
