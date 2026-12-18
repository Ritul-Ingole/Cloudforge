import { describe, expect, it } from 'vitest';
import type { ModuleCatalog, ModuleDef } from '../src/catalog/types.js';
import { PLANNING_PROFILES } from '../src/profiles.js';
import { computeScores } from '../src/scores.js';
import type { EnvironmentIR, ResolvedGraph } from '../src/types.js';
import { compileOk, fixtureInput } from './compile-helpers.js';

const cost = { hourlyUsd: '0.5' } as Parameters<typeof computeScores>[4];
const moduleDef = (id: string, seconds: number) => ({ id, baselineReadySeconds: seconds }) as ModuleDef;
const catalog = (weights: Record<string, number>): ModuleCatalog => ({
  version: 't',
  contentDigests: {},
  modules: Object.entries(weights).map(([id, s]) => moduleDef(id, s)),
});
const instance = (name: string, moduleId: string, component: string | null) => ({
  instance: name,
  moduleId,
  moduleVersion: '1',
  component,
  inputs: {},
});
const irOf = (instances: ReturnType<typeof instance>[]) =>
  ({ moduleInstances: instances }) as unknown as EnvironmentIR;
const graphOf = (order: string[], edges: [string, string][]): ResolvedGraph => ({
  nodes: [...order],
  order,
  edges: edges.map(([from, to]) => ({ from, to, kinds: ['dependsOn' as const], vias: [] })),
});

describe('computeScores', () => {
  // a depends on b; c is independent. Longest path: a(5) after b(3) = 8; c = 7. Environment: 2 + 1.
  const ir = irOf([
    instance('env', 'env-a', null),
    instance('env2', 'env-b', null),
    instance('a', 'comp-a', 'a'),
    instance('b', 'comp-b', 'b'),
    instance('c', 'comp-c', 'c'),
  ]);
  const graph = graphOf(['b', 'c', 'a'], [['a', 'b']]);
  const weights = { 'env-a': 2, 'env-b': 1, 'comp-a': 5, 'comp-b': 3, 'comp-c': 7 };
  const [minimal, balanced] = PLANNING_PROFILES;

  it('adds the environment modules once and the longest dependency path', () => {
    const scores = computeScores(ir, catalog(weights), graph, minimal, cost);
    expect(scores).toEqual({
      costPerHourUsd: '0.5',
      estimatedReadySeconds: 11,
      isolation: 100,
      parity: null,
    });
  });

  it('rounds up for the balanced factor (11 x 4 / 5 = 8.8 gives 9)', () => {
    expect(computeScores(ir, catalog(weights), graph, balanced, cost).estimatedReadySeconds).toBe(9);
  });

  it('is exact when the total divides (10 x 4 / 5 = 8)', () => {
    expect(
      computeScores(ir, catalog({ ...weights, 'comp-a': 4 }), graph, balanced, cost).estimatedReadySeconds,
    ).toBe(8);
  });

  it('gives only the environment weight when there are no component modules (aws)', () => {
    const awsLike = irOf([instance('env', 'env-a', null), instance('task', 'env-b', null)]);
    expect(computeScores(awsLike, catalog(weights), graph, minimal, cost).estimatedReadySeconds).toBe(3);
  });

  it('copies costPerHourUsd as is, including null', () => {
    const unknown = { hourlyUsd: null } as Parameters<typeof computeScores>[4];
    expect(computeScores(ir, catalog(weights), graph, minimal, unknown).costPerHourUsd).toBeNull();
  });

  it('throws on an unsupported factor and on a module missing from the catalog', () => {
    const odd = { ...minimal, readyFactor: 0.5 } as unknown as (typeof PLANNING_PROFILES)[number];
    expect(() => computeScores(ir, catalog(weights), graph, odd, cost)).toThrow(/factor/);
    expect(() => computeScores(ir, catalog({}), graph, minimal, cost)).toThrow(/catalog/);
  });
});

describe('scores of the fixtures', () => {
  const ready = (fixture: string) => {
    const { document } = compileOk(fixtureInput(fixture));
    return [
      document.selected.scores.estimatedReadySeconds,
      document.alternatives[0]?.scores.estimatedReadySeconds,
    ];
  };
  it('notes-local is 39 s (balanced 32 s)', () => {
    expect(ready('notes-local.yaml')).toEqual([39, 32]);
  });
  it('notes-aws is 100 s (balanced 80 s)', () => {
    expect(ready('notes-aws.yaml')).toEqual([100, 80]);
  });
  it('isolation is 100, parity null, and cost per hour is the estimate', () => {
    const { document } = compileOk(fixtureInput('notes-aws.yaml'));
    expect(document.selected.scores).toEqual({
      costPerHourUsd: '0.043698',
      estimatedReadySeconds: 100,
      isolation: 100,
      parity: null,
    });
  });
});
