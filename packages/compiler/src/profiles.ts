/**
 * Planning profiles, component sizes and the Fargate task size table.
 *
 * @see docs/specs/COMPILER.md#6-stage-5-candidate-generation
 */

/** Built-in profiles in registry order. `readyFactor` scales the estimated ready time. */
export const PLANNING_PROFILES = [
  { id: 'minimal-cost', autoSize: 'xs', awsCapacity: 'FARGATE_SPOT', readyFactor: 1 },
  { id: 'balanced', autoSize: 's', awsCapacity: 'FARGATE', readyFactor: 0.8 },
] as const satisfies readonly {
  id: 'minimal-cost' | 'balanced';
  autoSize: 'xs' | 's';
  awsCapacity: 'FARGATE_SPOT' | 'FARGATE';
  readyFactor: 1 | 0.8;
}[];

export type PlanningProfile = (typeof PLANNING_PROFILES)[number];

/** Component sizes: vCPU, CPU units and memory. */
export const SIZE_TABLE: Readonly<
  Record<'xs' | 's' | 'm', { vcpu: string; cpuUnits: number; memoryMiB: number }>
> = {
  xs: { vcpu: '0.25', cpuUnits: 256, memoryMiB: 512 },
  s: { vcpu: '0.5', cpuUnits: 512, memoryMiB: 1024 },
  m: { vcpu: '1', cpuUnits: 1024, memoryMiB: 2048 },
};

const range = (from: number, to: number): number[] => {
  const out: number[] = [];
  for (let memory = from; memory <= to; memory += 1024) out.push(memory);
  return out;
};

/** Allowed Fargate (CPU units, memory MiB) combinations, CPU ascending and memory ascending. */
export const FARGATE_TABLE: readonly { cpu: number; memory: readonly number[] }[] = [
  { cpu: 256, memory: [512, 1024, 2048] },
  { cpu: 512, memory: range(1024, 4096) },
  { cpu: 1024, memory: range(2048, 8192) },
  { cpu: 2048, memory: range(4096, 16384) },
  { cpu: 4096, memory: range(8192, 30720) },
];

/**
 * The first (cpu, memory) pair in ascending table order with `cpu >= sumCpu` and `memory >= sumMem`,
 * or `null` when no pair fits.
 */
export function fargateTaskSize(sumCpu: number, sumMem: number): { cpu: number; memory: number } | null {
  for (const row of FARGATE_TABLE) {
    if (row.cpu < sumCpu) continue;
    const memory = row.memory.find((m) => m >= sumMem);
    if (memory !== undefined) return { cpu: row.cpu, memory };
  }
  return null;
}
