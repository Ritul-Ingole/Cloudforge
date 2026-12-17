import { describe, expect, it } from 'vitest';
import { PLANNING_PROFILES } from '../../src/profiles.js';
import { buildCandidateShell } from '../../src/stages/candidates.js';
import { component, specOf } from './helpers.js';

const [minimal, balanced] = PLANNING_PROFILES;
const sized = (
  name: string,
  size: 'auto' | 'xs' | 's' | 'm',
  type: 'container-service' | 'postgres' = 'container-service',
) => ({
  ...component(name, { type }),
  size,
});

describe('buildCandidateShell', () => {
  const spec = specOf([sized('web', 'auto'), sized('api', 'm'), sized('db', 'xs', 'postgres')]);

  it('resolves auto to the profile size and keeps explicit sizes', () => {
    expect(buildCandidateShell(minimal, spec, 'local_docker')).toEqual({
      profile: 'minimal-cost',
      resolvedSizes: { api: 'm', db: 'xs', web: 'xs' },
      aws: null,
    });
    expect(buildCandidateShell(balanced, spec, 'simulated')).toEqual({
      profile: 'balanced',
      resolvedSizes: { api: 'm', db: 'xs', web: 's' },
      aws: null,
    });
  });

  it('T-CMP-07: on aws sums all components and picks the first fitting task size with the profile capacity', () => {
    // minimal-cost: 256 + 1024 + 256 = 1536 CPU and 512 + 2048 + 512 = 3072 MiB. CPU 1024 is too small, so the 2048 row applies; its first memory >= 3072 is 4096.
    expect(buildCandidateShell(minimal, spec, 'aws')).toEqual({
      profile: 'minimal-cost',
      resolvedSizes: { api: 'm', db: 'xs', web: 'xs' },
      aws: { capacityProvider: 'FARGATE_SPOT', taskCpu: 2048, taskMemory: 4096 },
    });
    // balanced: 512 + 1024 + 256 = 1792 CPU, 1024 + 2048 + 512 = 3584 MiB
    expect(buildCandidateShell(balanced, spec, 'aws')).toEqual({
      profile: 'balanced',
      resolvedSizes: { api: 'm', db: 'xs', web: 's' },
      aws: { capacityProvider: 'FARGATE', taskCpu: 2048, taskMemory: 4096 },
    });
  });

  it('T-CMP-07: three s components need 1536 CPU and 3072 MiB; 1024 CPU is too small, so the first fit is 2048 / 4096', () => {
    const three = specOf([sized('a', 's'), sized('b', 's'), sized('c', 's')]);
    const shell = buildCandidateShell(minimal, three, 'aws');
    expect('aws' in shell && shell.aws).toEqual({
      capacityProvider: 'FARGATE_SPOT',
      taskCpu: 2048,
      taskMemory: 4096,
    });
  });

  it('T-CMP-07: one xs component fits the smallest task', () => {
    const shell = buildCandidateShell(minimal, specOf([sized('a', 'auto')]), 'aws');
    expect('aws' in shell && shell.aws).toMatchObject({ taskCpu: 256, taskMemory: 512 });
  });

  it('T-CMP-07: reports compile.fargate_size_unavailable when the sums exceed the largest task', () => {
    const big = specOf(['a', 'b', 'c', 'd', 'e'].map((n) => sized(n, 'm'))); // 5120 CPU
    const shell = buildCandidateShell(minimal, big, 'aws');
    expect(shell).toMatchObject({
      issues: [
        {
          code: 'compile.fargate_size_unavailable',
          severity: 'error',
          path: '/spec/components',
          meta: { profile: 'minimal-cost', sumCpu: 5120, sumMemory: 10240 },
        },
      ],
    });
    // The same spec is fine on other target kinds (no task size).
    expect('issues' in buildCandidateShell(minimal, big, 'local_docker')).toBe(false);
  });

  it('sorts resolvedSizes keys by component name', () => {
    const shell = buildCandidateShell(minimal, specOf([sized('z', 'auto'), sized('a', 'auto')]), 'simulated');
    expect(Object.keys('resolvedSizes' in shell ? shell.resolvedSizes : {})).toEqual(['a', 'z']);
  });
});
