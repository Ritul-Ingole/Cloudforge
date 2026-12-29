import { TargetConfigSchema } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { applyLimitOf, targetSemaphore } from '../src/consumer/target-semaphore.js';

/**
 * CF-085 step 3: two applies on one aws target run one at a time. This uses the same semaphore and the same limit
 * read from the target config that the apply handler uses (`applyLimitOf` and `targetSemaphore`). The work is a fake
 * with a delay, not the full apply handler, so it proves the serialization path and not the handler's own code.
 */

const AWS_CONFIG = TargetConfigSchema.parse({
  kind: 'aws',
  accountId: '123456789012',
  region: 'ap-south-1',
  allowedRegions: ['ap-south-1'],
  provisionerRoleArn: 'arn:aws:iam::123456789012:role/cloudforge-provisioner',
  executionRoleArn: 'arn:aws:iam::123456789012:role/cloudforge-ecs-execution',
  codebuildProjectName: 'cloudforge-builder',
  clusterArn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cloudforge-sandbox',
  vpcId: 'vpc-0123456789abcdef0',
  subnetIds: ['subnet-01234567', 'subnet-89abcdef'],
  ecrRepositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cloudforge-env',
  stateBucket: 'cloudforge-state-123456789012-aps1',
  artifactsBucket: 'cloudforge-artifacts-123456789012-aps1',
  ssmPrefix: '/cloudforge',
  ingressCidrs: ['203.0.113.4/32'],
  allowPublicInternet: false,
  logRetentionDays: 3,
  maxConcurrentApplies: 1,
});

const TARGET = '0193f6a2-0000-7000-8000-0000000000f3';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('CF-085 AC-2: one concurrent apply per aws target', () => {
  it('the limit comes from the aws target config and is 1', () => {
    expect(applyLimitOf(AWS_CONFIG)).toBe(1);
  });

  it('two applies on one aws target never overlap, and the second starts after the first ends', async () => {
    const never = new AbortController().signal;
    const limit = applyLimitOf(AWS_CONFIG) ?? 1;
    const events: string[] = [];
    let running = 0;
    let peak = 0;
    const apply = (name: string) =>
      targetSemaphore.run(TARGET, limit, never, async () => {
        running += 1;
        peak = Math.max(peak, running);
        events.push(`start ${name}`);
        await sleep(20);
        events.push(`end ${name}`);
        running -= 1;
      });
    await Promise.all([apply('first'), apply('second')]);
    expect(peak).toBe(1);
    expect(events).toEqual(['start first', 'end first', 'start second', 'end second']);
  });
});
