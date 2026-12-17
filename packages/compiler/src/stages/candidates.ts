import type { Issue, TargetKind } from '@cloudforge/contracts';
import type { NormalizedSpec } from '@cloudforge/spec';
import { SIZE_TABLE, fargateTaskSize } from '../profiles.js';
import type { PlanningProfile } from '../profiles.js';
import type { CandidateShell } from '../types.js';
import { compareUtf8 } from './resolve.js';

/**
 * Stage 5: resolves component sizes for one profile (`auto` becomes the profile size) and, on aws,
 * the single Fargate task size and capacity provider. All components count toward the task size.
 * No fitting Fargate size gives `compile.fargate_size_unavailable`.
 *
 * @see docs/specs/COMPILER.md#6-stage-5-candidate-generation
 */
export function buildCandidateShell(
  profile: PlanningProfile,
  spec: NormalizedSpec,
  targetKind: TargetKind,
): CandidateShell | { issues: Issue[] } {
  const resolvedSizes: CandidateShell['resolvedSizes'] = {};
  let sumCpu = 0;
  let sumMem = 0;
  for (const c of [...spec.components].sort((a, b) => compareUtf8(a.name, b.name))) {
    const size = c.size === 'auto' ? profile.autoSize : c.size;
    resolvedSizes[c.name] = size;
    sumCpu += SIZE_TABLE[size].cpuUnits;
    sumMem += SIZE_TABLE[size].memoryMiB;
  }
  if (targetKind !== 'aws') return { profile: profile.id, resolvedSizes, aws: null };

  const task = fargateTaskSize(sumCpu, sumMem);
  if (task === null) {
    return {
      issues: [
        {
          code: 'compile.fargate_size_unavailable',
          message: `The components need ${String(sumCpu)} CPU units and ${String(sumMem)} MiB, more than the largest Fargate task.`,
          severity: 'error',
          path: '/spec/components',
          meta: { profile: profile.id, sumCpu, sumMemory: sumMem },
        },
      ],
    };
  }
  return {
    profile: profile.id,
    resolvedSizes,
    aws: { capacityProvider: profile.awsCapacity, taskCpu: task.cpu, taskMemory: task.memory },
  };
}
