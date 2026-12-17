import type {
  AnalysisComponent,
  AnalysisEdge,
  AnalysisResult,
  ComponentOverridesDoc,
} from '@cloudforge/contracts';
import { compareUtf8 } from '../sources/tree-digest.js';
import { finishGraph, startGraph } from './effective-graph.js';
import type { Graph } from './effective-graph.js';
import { pointerOf } from './evidence.js';
import { makeFinding } from './findings.js';
import { isSecretLike } from './secrets.js';

const OVERRIDES_FILE = 'overrides';

type ComponentOverride = ComponentOverridesDoc['components'][string];
type Env = AnalysisComponent['env'][number];
type FieldKey = keyof AnalysisComponent['fieldConfidence'];

/**
 * Applies user overrides to an analysis and returns the effective result. The input is never
 * modified. Steps, in this order: unknown names (warning `override.unknown_component`), excluded
 * components and their edges, per-component field replacements (`fieldConfidence` becomes `high`
 * and `overrides` evidence is added), edge removals, edge additions (`dependsOn`, `high`,
 * provenance `override`). Cycle detection is re-run on the new edge set, evidence ids are
 * reassigned (`E1..En`) and everything is sorted again.
 *
 * Env overrides: `value` replaces the entry (a secret-like value becomes `requires_input` with a
 * warning), `secretRef` becomes `requires_input` (the analysis has no secret-reference kind),
 * `fromComponent` becomes a `reference` plus a `reference` edge, `remove` deletes the entry.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#8-overrides
 */
export function applyOverrides(result: AnalysisResult, overrides: ComponentOverridesDoc): AnalysisResult {
  const graph = startGraph(result);
  const original = new Set(graph.components.map((c) => c.name));
  const names = Object.keys(overrides.components).sort(compareUtf8);

  const warn = (code: string, message: string, pointer: string, meta?: Record<string, string>) => {
    graph.findings.push(
      makeFinding(code, 'warning', message, {
        file: OVERRIDES_FILE,
        pointer,
        ...(meta ? { meta } : {}),
      }),
    );
  };
  const evidence = (pointer: string, note: string) =>
    graph.book.add({ file: OVERRIDES_FILE, pointer, line: null, note });

  for (const name of names) {
    if (!original.has(name)) {
      warn(
        'override.unknown_component',
        `Override for unknown component "${name}" was ignored.`,
        pointerOf(['components', name]),
        { component: name },
      );
    }
  }

  // 1. Exclusions: remove the component, its edges, and references to it from other components.
  const excluded = new Set(names.filter((n) => original.has(n) && overrides.components[n]?.exclude === true));
  graph.components = graph.components.filter((c) => !excluded.has(c.name));
  graph.edges = graph.edges.filter((e) => !excluded.has(e.from) && !excluded.has(e.to));
  for (const c of graph.components) {
    c.env = c.env.map((entry): Env => {
      if (
        entry.kind !== 'reference' ||
        entry.reference === null ||
        !excluded.has(entry.reference.component)
      ) {
        return entry;
      }
      warn(
        'override.dangling_reference',
        `Environment variable ${entry.name} of "${c.name}" referred to the excluded component "${entry.reference.component}".`,
        pointerOf(['components', c.name, 'env', entry.name]),
        { component: c.name, name: entry.name },
      );
      return { name: entry.name, kind: 'requires_input', value: null, reference: null };
    });
    if (c.env.length === 0) delete c.fieldConfidence.env;
  }

  // 2. Field replacements.
  const remaining = new Set(graph.components.map((c) => c.name));
  for (const c of graph.components) {
    const override = overrides.components[c.name];
    if (override === undefined) continue;
    applyFields(c, override, graph, remaining, warn, evidence);
  }

  // 3. Edge removals (every edge between the pair, any kind), then 4. additions.
  const known = (name: string) => original.has(name);
  overrides.edges.remove.forEach((edge, i) => {
    const pointer = pointerOf(['edges', 'remove', i]);
    for (const name of [edge.from, edge.to]) {
      if (!known(name)) {
        warn('override.unknown_component', `Edge removal names unknown component "${name}".`, pointer, {
          component: name,
        });
      }
    }
    graph.edges = graph.edges.filter((e) => !(e.from === edge.from && e.to === edge.to));
  });
  overrides.edges.add.forEach((edge, i) => {
    const pointer = pointerOf(['edges', 'add', i]);
    let usable = true;
    for (const name of [edge.from, edge.to]) {
      if (!known(name)) {
        warn('override.unknown_component', `Edge addition names unknown component "${name}".`, pointer, {
          component: name,
        });
      }
      if (!remaining.has(name)) usable = false;
    }
    if (usable) {
      addEdge(
        graph,
        edge.from,
        edge.to,
        'dependsOn',
        evidence(pointer, `Edge ${edge.from} -> ${edge.to} added by override`),
      );
    }
  });

  return finishGraph(result, graph);
}

function addEdge(graph: Graph, from: string, to: string, kind: AnalysisEdge['kind'], token: string): void {
  const same = graph.edges.find(
    (e) => e.from === from && e.to === to && e.kind === kind && e.provenance === 'override',
  );
  if (same) same.evidence.push(token);
  else graph.edges.push({ from, to, kind, provenance: 'override', confidence: 'high', evidence: [token] });
}

function applyFields(
  c: AnalysisComponent,
  o: ComponentOverride,
  graph: Graph,
  remaining: ReadonlySet<string>,
  warn: (code: string, message: string, pointer: string, meta?: Record<string, string>) => void,
  evidence: (pointer: string, note: string) => string,
): void {
  const base = ['components', c.name] as const;
  const mark = (field: FieldKey, segment: string) => {
    c.fieldConfidence[field] = 'high';
    c.evidence.push(evidence(pointerOf([...base, segment]), `Override of ${segment} for "${c.name}"`));
  };
  const notApplicable = (field: string) => {
    warn(
      'override.field_not_applicable',
      `Override of ${field} does not apply to the ${c.type} component "${c.name}" and was ignored.`,
      pointerOf([...base, field]),
      { component: c.name, field },
    );
  };

  if (o.type !== undefined) {
    if (o.type === 'postgres') {
      c.type = 'postgres';
      c.build = null;
      c.image = null;
      c.healthCheck = null;
      c.env = [];
      c.postgres ??= { database: 'app', user: 'app' };
      c.port ??= 5432;
      c.expose = 'internal';
      delete c.fieldConfidence.build;
      delete c.fieldConfidence.image;
      delete c.fieldConfidence.healthCheck;
      delete c.fieldConfidence.env;
      c.fieldConfidence.postgres = 'high';
      c.fieldConfidence.port ??= 'high';
      c.fieldConfidence.expose = 'high';
    } else {
      c.type = 'container-service';
      c.postgres = null;
      delete c.fieldConfidence.postgres;
    }
    mark('type', 'type');
  }
  if (o.port !== undefined) {
    c.port = o.port;
    mark('port', 'port');
  }
  if (o.expose !== undefined) {
    c.expose = o.expose;
    mark('expose', 'expose');
  }
  if (o.healthPath !== undefined) {
    if (c.type === 'postgres') notApplicable('healthPath');
    else {
      c.healthCheck = { path: o.healthPath };
      mark('healthCheck', 'healthPath');
    }
  }
  if (o.build !== undefined) {
    if (c.type === 'postgres') notApplicable('build');
    else {
      c.build = { context: o.build.context, dockerfile: o.build.dockerfile };
      mark('build', 'build');
    }
  }
  if (o.env !== undefined) {
    if (c.type === 'postgres') notApplicable('env');
    else applyEnv(c, o.env, graph, remaining, warn, evidence);
  }
}

function applyEnv(
  c: AnalysisComponent,
  envOverrides: NonNullable<ComponentOverride['env']>,
  graph: Graph,
  remaining: ReadonlySet<string>,
  warn: (code: string, message: string, pointer: string, meta?: Record<string, string>) => void,
  evidence: (pointer: string, note: string) => string,
): void {
  const replacedTargets = new Set<string>();
  for (const name of Object.keys(envOverrides).sort(compareUtf8)) {
    const change = envOverrides[name];
    if (change === undefined) continue;
    const pointer = pointerOf(['components', c.name, 'env', name]);
    const previous = c.env.find((e) => e.name === name);
    if (previous?.kind === 'reference' && previous.reference)
      replacedTargets.add(previous.reference.component);
    c.env = c.env.filter((e) => e.name !== name);
    if ('remove' in change) continue;

    c.evidence.push(evidence(pointer, `Override of environment variable ${name} for "${c.name}"`));
    if ('value' in change) {
      if (isSecretLike(name, change.value)) {
        c.env.push({ name, kind: 'requires_input', value: null, reference: null });
        warn(
          'analysis.secret_like_value',
          `The override for ${name} of "${c.name}" looks like a secret; the value was not stored.`,
          pointer,
          { name },
        );
      } else c.env.push({ name, kind: 'literal', value: change.value, reference: null });
    } else if ('secretRef' in change) {
      c.env.push({ name, kind: 'requires_input', value: null, reference: null });
    } else if (remaining.has(change.fromComponent.name)) {
      const target = change.fromComponent.name;
      c.env.push({
        name,
        kind: 'reference',
        value: null,
        reference: { component: target, output: change.fromComponent.output },
      });
      addEdge(
        graph,
        c.name,
        target,
        'reference',
        evidence(pointer, `${name} of "${c.name}" refers to "${target}" (override)`),
      );
    } else {
      c.env.push({ name, kind: 'requires_input', value: null, reference: null });
      warn(
        'override.unknown_component',
        `Environment override ${name} of "${c.name}" refers to unknown component "${change.fromComponent.name}".`,
        pointer,
        { component: change.fromComponent.name },
      );
    }
  }

  // A reference edge that came from a replaced or removed env entry goes away unless another entry still needs it.
  for (const target of replacedTargets) {
    const stillUsed = c.env.some((e) => e.kind === 'reference' && e.reference?.component === target);
    if (!stillUsed)
      graph.edges = graph.edges.filter(
        (e) => !(e.from === c.name && e.to === target && e.kind === 'reference'),
      );
  }
  if (c.env.length > 0) {
    c.fieldConfidence.env = 'high';
  } else delete c.fieldConfidence.env;
}
