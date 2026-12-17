import type { AnalysisComponent, AnalysisEdge, Finding } from '@cloudforge/contracts';
import { topoSortWithCycle } from '@cloudforge/core';

type Where = { file?: string; pointer?: string; meta?: Record<string, string | string[]> };

/** Builds a finding, leaving out optional fields that are not set. */
export function makeFinding(
  code: string,
  severity: Finding['severity'],
  message: string,
  where: Where = {},
): Finding {
  return {
    code,
    severity,
    message,
    ...(where.file !== undefined ? { file: where.file } : {}),
    ...(where.pointer !== undefined ? { pointer: where.pointer } : {}),
    ...(where.meta !== undefined ? { meta: where.meta } : {}),
  };
}

/**
 * Finds a dependency cycle over `dependsOn` and `reference` edges with `topoSortWithCycle`.
 * Returns one `analysis.dependency_cycle` error finding (meta `cycle`, for example `a,b,a`), or none.
 *
 * @see docs/specs/COMPILER.md#4-stage-3-resolve-and-order
 */
export function cycleFindings(components: AnalysisComponent[], edges: AnalysisEdge[]): Finding[] {
  const names = components.map((c) => c.name);
  const known = new Set(names);
  const deps = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!known.has(edge.from) || !known.has(edge.to)) continue;
    const set = deps.get(edge.from) ?? new Set<string>();
    set.add(edge.to);
    deps.set(edge.from, set);
  }
  const result = topoSortWithCycle(names, deps);
  if (result.ok) return [];
  return [
    makeFinding('analysis.dependency_cycle', 'error', `Dependency cycle: ${result.cycle.join(' -> ')}`, {
      meta: { cycle: result.cycle },
    }),
  ];
}
