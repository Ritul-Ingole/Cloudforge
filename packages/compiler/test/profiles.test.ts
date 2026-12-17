import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { FARGATE_TABLE, PLANNING_PROFILES, SIZE_TABLE, fargateTaskSize } from '../src/profiles.js';
import { assertProperty } from './stages/helpers.js';

describe('planning profiles and sizes', () => {
  it('lists minimal-cost then balanced with the documented values', () => {
    expect(PLANNING_PROFILES).toEqual([
      { id: 'minimal-cost', autoSize: 'xs', awsCapacity: 'FARGATE_SPOT', readyFactor: 1 },
      { id: 'balanced', autoSize: 's', awsCapacity: 'FARGATE', readyFactor: 0.8 },
    ]);
  });

  it('has the documented size table', () => {
    expect(SIZE_TABLE).toEqual({
      xs: { vcpu: '0.25', cpuUnits: 256, memoryMiB: 512 },
      s: { vcpu: '0.5', cpuUnits: 512, memoryMiB: 1024 },
      m: { vcpu: '1', cpuUnits: 1024, memoryMiB: 2048 },
    });
  });
});

// Copied from docs/specs/COMPILER.md section 6 as explicit lists, independent of the implementation.
const SECTION_6: [number, number[]][] = [
  [256, [512, 1024, 2048]],
  [512, [1024, 2048, 3072, 4096]],
  [1024, [2048, 3072, 4096, 5120, 6144, 7168, 8192]],
  [2048, [4096, 5120, 6144, 7168, 8192, 9216, 10240, 11264, 12288, 13312, 14336, 15360, 16384]],
  [
    4096,
    [
      8192, 9216, 10240, 11264, 12288, 13312, 14336, 15360, 16384, 17408, 18432, 19456, 20480, 21504, 22528,
      23552, 24576, 25600, 26624, 27648, 28672, 29696, 30720,
    ],
  ],
];

describe('fargateTaskSize', () => {
  it('T-CMP-07: the table equals COMPILER section 6', () => {
    expect(FARGATE_TABLE.map((r) => [r.cpu, [...r.memory]])).toEqual(SECTION_6);
  });

  it.each([
    [768, 1536, 1024, 2048],
    [0, 0, 256, 512],
    [256, 512, 256, 512],
    [256, 2048, 256, 2048],
    [256, 2049, 512, 3072],
    [257, 512, 512, 1024],
    [512, 4096, 512, 4096],
    [512, 4097, 1024, 5120],
    [1024, 8192, 1024, 8192],
    [1025, 2048, 2048, 4096],
    [768, 3000, 1024, 3072],
    [2048, 16384, 2048, 16384],
    [4096, 30720, 4096, 30720],
    [300, 6144, 1024, 6144],
  ])(
    'T-CMP-07: sums %i CPU and %i MiB give %i / %i (first fit in ascending table order)',
    (cpu, mem, taskCpu, taskMem) => {
      expect(fargateTaskSize(cpu, mem)).toEqual({ cpu: taskCpu, memory: taskMem });
    },
  );

  it.each([
    [4097, 512],
    [256, 30721],
    [4096, 30721],
    [8192, 1],
  ])('T-CMP-07: sums %i CPU and %i MiB do not fit any task', (cpu, mem) => {
    expect(fargateTaskSize(cpu, mem)).toBeNull();
  });

  it('T-CMP-07: matches a brute-force search of the table for random sums (seeded)', () => {
    assertProperty(
      fc.property(fc.integer({ min: 0, max: 4200 }), fc.integer({ min: 0, max: 31000 }), (cpu, mem) => {
        const pairs = SECTION_6.flatMap(([c, ms]) => ms.map((m) => [c, m] as const));
        const best = pairs.find(([c, m]) => c >= cpu && m >= mem);
        expect(fargateTaskSize(cpu, mem)).toEqual(best ? { cpu: best[0], memory: best[1] } : null);
      }),
    );
  });
});
