import type { CostEstimate } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { ModuleCatalog } from './catalog/types.js';
import type { Candidate } from './document.js';
import type { PlanningProfile } from './profiles.js';
import type { EnvironmentIR, ResolvedGraph } from './types.js';

/**
 * Scores of a candidate. `estimatedReadySeconds` is the sum of the environment modules (each once) plus
 * the longest dependency path over the components, where a component weighs the `baselineReadySeconds`
 * of its module. The weights come from the IR's module instances, looked up in the catalog. The profile
 * factor uses integer math: 1 keeps the total, 0.8 gives `ceil(total * 4 / 5)`.
 *
 * @see docs/specs/COMPILER.md#8-stage-78-cost-policy-feasibility-scores-selection
 */
export function computeScores(
  ir: EnvironmentIR,
  catalog: ModuleCatalog,
  graph: ResolvedGraph,
  profile: PlanningProfile,
  cost: CostEstimate,
): Candidate['scores'] {
  const weightOf = (moduleId: string): number => {
    const module = catalog.modules.find((m) => m.id === moduleId);
    if (module === undefined)
      throw new AppError('INTERNAL', `scores: module "${moduleId}" is not in the catalog`);
    return module.baselineReadySeconds;
  };
  let environmentTotal = 0;
  const componentWeight = new Map<string, number>();
  for (const instance of ir.moduleInstances) {
    const weight = weightOf(instance.moduleId);
    if (instance.component === null) environmentTotal += weight;
    else componentWeight.set(instance.component, (componentWeight.get(instance.component) ?? 0) + weight);
  }

  // `graph.order` lists dependencies first, so every dependency is finished before its dependents.
  const finish = new Map<string, number>();
  let longest = 0;
  for (const name of graph.order) {
    let start = 0;
    for (const edge of graph.edges) if (edge.from === name) start = Math.max(start, finish.get(edge.to) ?? 0);
    const done = start + (componentWeight.get(name) ?? 0);
    finish.set(name, done);
    longest = Math.max(longest, done);
  }

  const total = environmentTotal + longest;
  const factor: number = profile.readyFactor;
  let seconds: number;
  if (factor === 1) seconds = total;
  else if (factor === 0.8) seconds = Math.trunc((total * 4 + 4) / 5);
  else throw new AppError('INTERNAL', `scores: unsupported ready factor ${String(factor)}`);

  return { costPerHourUsd: cost.hourlyUsd, estimatedReadySeconds: seconds, isolation: 100, parity: null };
}
