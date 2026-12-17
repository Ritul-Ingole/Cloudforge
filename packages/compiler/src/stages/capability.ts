import type { Issue, TargetKind } from '@cloudforge/contracts';
import { pointerSegment, sortIssues, sortedComponents } from './resolve.js';
import type { CompileInput } from '../types.js';
import type { ModuleCatalog } from '../catalog/types.js';

const MAX_COMPONENTS = 6;

/**
 * Whether the catalog can provide a component of `type` on a target of `kind`. A type is supported
 * when the catalog has a component-scope module for (kind, type), or the kind has an environment-scope
 * module with an input named `containers` (aws-ecs-env-task, which consumes all components of the
 * environment). COMPILER section 5 says "module for (target.kind, component.type)", which cannot hold
 * literally for aws: its catalog has only environment modules.
 *
 * @see docs/specs/MODULE_CATALOG.md#23-aws-inframodulesaws-provider-hashicorpaws--60
 */
export function supportsComponentType(
  catalog: ModuleCatalog,
  kind: TargetKind,
  type: 'container-service' | 'postgres',
): boolean {
  return catalog.modules.some(
    (m) =>
      m.targetKind === kind &&
      ((m.scope === 'component' && m.componentType === type) ||
        (m.scope === 'environment' && m.inputs.some((input) => input.name === 'containers'))),
  );
}

/**
 * Stage 4: checks the spec against the target and the catalog. Returns every problem found (an empty
 * list means pass). Issue paths index the name-sorted components; component issues carry `meta.component`.
 *
 * @see docs/specs/COMPILER.md#5-stage-4-target-and-capability-check
 */
export function capabilityStage(
  input: Pick<CompileInput, 'spec' | 'target' | 'availableSecretNames' | 'catalog'>,
): Issue[] {
  const { spec, target, catalog } = input;
  const issues: Issue[] = [];
  const add = (code: string, message: string, path: string | undefined, meta: Record<string, unknown>) =>
    issues.push({ code, message, severity: 'error', ...(path === undefined ? {} : { path }), meta });

  if (spec.target !== target.name) {
    add(
      'compile.target_mismatch',
      `The spec targets "${spec.target}" but the environment uses "${target.name}".`,
      '/spec/target',
      {
        expected: target.name,
        actual: spec.target,
      },
    );
  }
  if (!target.enabled) {
    add('compile.target_disabled', `Target "${target.name}" is disabled.`, undefined, {
      target: target.name,
    });
  }
  if (target.kind === 'aws' && spec.region === null) {
    add('compile.region_required', 'An aws target needs spec.region.', '/spec/region', {
      targetKind: target.kind,
    });
  } else if (target.kind !== 'aws' && spec.region !== null) {
    add(
      'compile.region_not_applicable',
      `spec.region does not apply to ${target.kind} targets.`,
      '/spec/region',
      {
        targetKind: target.kind,
      },
    );
  }

  const components = sortedComponents(spec);
  const available = new Set(input.availableSecretNames);
  components.forEach((c, i) => {
    const base = `/spec/components/${String(i)}`;
    if (!supportsComponentType(catalog, target.kind, c.type)) {
      add(
        'compile.unsupported_component_type',
        `${c.type} components are not available on ${target.kind} targets.`,
        `${base}/type`,
        {
          component: c.name,
          type: c.type,
          targetKind: target.kind,
        },
      );
    }
    for (const entry of c.env) {
      if (entry.source.kind === 'secretRef' && !available.has(entry.source.secret)) {
        add(
          'compile.secret_not_found',
          `Secret "${entry.source.secret}" does not exist in the organization.`,
          `${base}/env/${pointerSegment(entry.name)}`,
          {
            component: c.name,
            secret: entry.source.secret,
          },
        );
      }
    }
  });
  if (components.length > MAX_COMPONENTS) {
    add(
      'compile.too_many_components',
      `A spec may have at most ${String(MAX_COMPONENTS)} components.`,
      '/spec/components',
      {
        count: components.length,
        limit: MAX_COMPONENTS,
      },
    );
  }

  if (target.kind === 'aws') {
    // One task shares a network namespace, so every port may be used once. Postgres counts as 5432.
    const byPort = new Map<number, { name: string; index: number }[]>();
    components.forEach((c, index) =>
      byPort.set(c.port, [...(byPort.get(c.port) ?? []), { name: c.name, index }]),
    );
    for (const [port, members] of byPort) {
      if (members.length < 2) continue;
      for (const member of members) {
        add(
          'compile.port_conflict',
          `Port ${String(port)} is used by more than one component.`,
          `/spec/components/${String(member.index)}/port`,
          {
            component: member.name,
            port,
            with: members.filter((m) => m.name !== member.name).map((m) => m.name),
          },
        );
      }
    }
  }
  return sortIssues(issues);
}
