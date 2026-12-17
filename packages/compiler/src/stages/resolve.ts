import type { Issue } from '@cloudforge/contracts';
import { topoSortWithCycle } from '@cloudforge/core';
import { COMPONENT_OUTPUTS } from '@cloudforge/spec';
import type { NormalizedComponent, NormalizedSpec } from '@cloudforge/spec';
import type { GraphEdge, ResolvedGraph } from '../types.js';

/**
 * Orders strings by the bytes of their UTF-8 encoding (the same as code point order). Never use
 * `localeCompare`: its result depends on the process locale.
 */
export function compareUtf8(a: string, b: string): number {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  const length = Math.min(x.length, y.length);
  for (let i = 0; i < length; i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return x.length - y.length;
}

/** Sorts issues by (path, code); a missing path sorts first. Message and meta only break ties. */
export function sortIssues(issues: Issue[]): Issue[] {
  const key = (i: Issue) => [i.path ?? '', i.code, i.message, JSON.stringify(i.meta ?? null)] as const;
  return [...issues].sort((a, b) => {
    if ((a.path === undefined) !== (b.path === undefined)) return a.path === undefined ? -1 : 1;
    const ka = key(a);
    const kb = key(b);
    for (let n = 0; n < ka.length; n++) {
      const diff = compareUtf8(ka[n] ?? '', kb[n] ?? '');
      if (diff !== 0) return diff;
    }
    return 0;
  });
}

/** JSON Pointer segment escape (RFC 6901). */
export const pointerSegment = (s: string): string => s.replaceAll('~', '~0').replaceAll('/', '~1');

/** Components in name order: the order used by issue paths and by the digest. */
export function sortedComponents(spec: NormalizedSpec): NormalizedComponent[] {
  return [...spec.components].sort((a, b) => compareUtf8(a.name, b.name));
}

type RawEdge = { from: string; to: string; kind: 'dependsOn' | 'reference'; via: string | null };

/**
 * Stage 3: resolves `dependsOn` and `fromComponent` references into a graph and orders it,
 * dependencies first. Reference problems are collected; the cycle check runs only when there are none.
 * Issue paths index the name-sorted components, and every issue carries `meta.component`.
 *
 * @see docs/specs/COMPILER.md#4-stage-3-resolve-and-order
 */
export function resolveStage(
  spec: NormalizedSpec,
): { ok: true; graph: ResolvedGraph } | { ok: false; issues: Issue[] } {
  const components = sortedComponents(spec);
  const byName = new Map(components.map((c) => [c.name, c]));
  const issues: Issue[] = [];
  const raw: RawEdge[] = [];
  const problem = (code: string, message: string, path: string, component: string, extra: object = {}) =>
    issues.push({ code, message, severity: 'error', path, meta: { component, ...extra } });

  components.forEach((c, i) => {
    const base = `/spec/components/${String(i)}`;
    c.dependsOn.forEach((target, j) => {
      const path = `${base}/dependsOn/${String(j)}`;
      if (target === c.name) {
        problem('compile.self_dependency', `Component "${c.name}" depends on itself.`, path, c.name);
      } else if (!byName.has(target)) {
        problem(
          'compile.unresolved_reference',
          `Component "${c.name}" depends on unknown "${target}".`,
          path,
          c.name,
          { target },
        );
      } else {
        raw.push({ from: c.name, to: target, kind: 'dependsOn', via: null });
      }
    });
    for (const entry of c.env) {
      if (entry.source.kind !== 'fromComponent') continue;
      const { component: target, output } = entry.source;
      const path = `${base}/env/${pointerSegment(entry.name)}`;
      const targetComponent = byName.get(target);
      if (target === c.name) {
        problem(
          'compile.self_dependency',
          `Environment variable ${entry.name} of "${c.name}" refers to itself.`,
          path,
          c.name,
        );
      } else if (targetComponent === undefined) {
        problem(
          'compile.unresolved_reference',
          `Environment variable ${entry.name} of "${c.name}" refers to unknown "${target}".`,
          path,
          c.name,
          { target },
        );
      } else if (!(COMPONENT_OUTPUTS[targetComponent.type] as readonly string[]).includes(output)) {
        problem(
          'compile.unsupported_output',
          `"${target}" (${targetComponent.type}) has no output "${output}".`,
          path,
          c.name,
          { target, output },
        );
      } else {
        raw.push({ from: c.name, to: target, kind: 'reference', via: entry.name });
      }
    }
  });
  if (issues.length > 0) return { ok: false, issues: sortIssues(issues) };

  const merged = new Map<
    string,
    { from: string; to: string; kinds: Set<GraphEdge['kinds'][number]>; vias: Set<string> }
  >();
  for (const e of raw) {
    const key = `${e.from}\0${e.to}`;
    const edge = merged.get(key) ?? { from: e.from, to: e.to, kinds: new Set(), vias: new Set<string>() };
    edge.kinds.add(e.kind);
    if (e.via !== null) edge.vias.add(e.via);
    merged.set(key, edge);
  }
  const edges: GraphEdge[] = [...merged.values()]
    .map((e) => ({
      from: e.from,
      to: e.to,
      kinds: [...e.kinds].sort(compareUtf8),
      vias: [...e.vias].sort(compareUtf8),
    }))
    .sort((a, b) => compareUtf8(a.from, b.from) || compareUtf8(a.to, b.to));

  const nodes = components.map((c) => c.name);
  const deps = new Map<string, Set<string>>();
  for (const e of edges) deps.set(e.from, (deps.get(e.from) ?? new Set<string>()).add(e.to));
  const sorted = topoSortWithCycle(nodes, deps);
  if (!sorted.ok) {
    return {
      ok: false,
      issues: [
        {
          code: 'compile.dependency_cycle',
          message: `Dependency cycle: ${sorted.cycle.join(' -> ')}.`,
          severity: 'error',
          meta: { cycle: sorted.cycle.join(',') },
        },
      ],
    };
  }
  return { ok: true, graph: { nodes, edges, order: sorted.order } };
}
