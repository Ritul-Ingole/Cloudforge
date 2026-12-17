import type { AnalysisComponent, AnalysisResult } from '@cloudforge/contracts';
import { parseSpecYaml, specToYaml } from '@cloudforge/spec';
import type { EnvironmentSpecV1, Issue } from '@cloudforge/spec';
import { compareUtf8 } from '../sources/tree-digest.js';
import { isSecretLike } from './secrets.js';

type SpecComponent = EnvironmentSpecV1['spec']['components'][number];
type SpecEnv = Record<string, { value: string } | { fromComponent: { name: string; output: string } }>;

const issue = (code: string, message: string, path: string, meta?: Record<string, unknown>): Issue => ({
  code,
  message,
  severity: 'error',
  path,
  ...(meta ? { meta } : {}),
});

/** Env entries of one component: spec env plus a note for every entry that cannot be written. */
function convertEnv(c: AnalysisComponent, notes: string[]): SpecEnv {
  const env: SpecEnv = {};
  for (const entry of [...c.env].sort((a, b) => compareUtf8(a.name, b.name))) {
    if (entry.kind === 'reference' && entry.reference) {
      env[entry.name] = {
        fromComponent: { name: entry.reference.component, output: entry.reference.output },
      };
    } else if (entry.kind === 'literal' && entry.value !== null && !isSecretLike(entry.name, entry.value)) {
      env[entry.name] = { value: entry.value };
    } else {
      notes.push(
        `Set ${entry.name} on "${c.name}": no usable value was detected (it was interpolated, unset or secret-like).`,
      );
    }
  }
  return env;
}

/**
 * Builds a draft `EnvironmentSpec` from an effective analysis (analysis plus overrides). Never
 * throws: problems come back as `{ ok: false, issues }`. Refuses a cycle (`draft.cycle`), no
 * components (`draft.no_components`) and a container service without a port (`draft.missing_port`,
 * path `/components/<name>`). The generated YAML is validated with `parseSpecYaml`; its issues are
 * returned if it fails. `requires_input` env entries are left out and listed in `notes`. The
 * analysis has no seed information, so a draft never contains `seed.sqlFile`.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#9-draft-spec-generation
 */
export function draftSpecFromAnalysis(
  effective: AnalysisResult,
  opts: { name: string; target: string; ttlHours?: number },
): { ok: true; spec: EnvironmentSpecV1; notes: string[] } | { ok: false; issues: Issue[] } {
  const issues: Issue[] = [];
  if (effective.components.length === 0) {
    return {
      ok: false,
      issues: [issue('draft.no_components', 'The analysis has no components.', '/components')],
    };
  }
  const cycle = effective.findings.find((f) => f.code === 'analysis.dependency_cycle');
  if (cycle) {
    const path = cycle.meta?.['cycle'];
    issues.push(
      issue(
        'draft.cycle',
        'The components depend on each other in a cycle; remove an edge first.',
        '/components',
        {
          cycle: Array.isArray(path) ? path.join(',') : '',
        },
      ),
    );
  }
  for (const c of effective.components) {
    if (c.type === 'container-service' && c.port === null) {
      issues.push(
        issue(
          'draft.missing_port',
          `Component "${c.name}" has no port; set one with an override.`,
          `/components/${c.name}`,
        ),
      );
    }
  }
  if (issues.length > 0) return { ok: false, issues };

  const notes: string[] = [];
  const components: SpecComponent[] = [...effective.components]
    .sort((a, b) => compareUtf8(a.name, b.name))
    .map((c): SpecComponent => {
      if (c.type === 'postgres') {
        return {
          name: c.name,
          type: 'postgres',
          postgres: {
            version: '17',
            database: c.postgres?.database ?? 'app',
            user: c.postgres?.user ?? 'app',
          },
        };
      }
      const env = convertEnv(c, notes);
      const dependsOn = [...new Set(effective.edges.filter((e) => e.from === c.name).map((e) => e.to))].sort(
        compareUtf8,
      );
      const health = c.healthCheck;
      const trusted = c.fieldConfidence.healthCheck === 'medium' || c.fieldConfidence.healthCheck === 'high';
      const base = { name: c.name, type: 'container-service' as const, port: c.port ?? 0, expose: c.expose };
      return {
        ...base,
        ...(c.build
          ? {
              build: {
                context: c.build.context,
                ...(c.build.dockerfile === 'Dockerfile' ? {} : { dockerfile: c.build.dockerfile }),
              },
            }
          : c.image !== null
            ? { image: c.image }
            : {}),
        ...(health && trusted ? { healthCheck: { path: health.path } } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
      };
    });

  const draft: EnvironmentSpecV1 = {
    apiVersion: 'cloudforge.dev/v1',
    kind: 'EnvironmentSpec',
    metadata: { name: opts.name },
    spec: {
      target: opts.target,
      ttl: { hours: opts.ttlHours ?? 24 },
      planningProfile: 'minimal-cost',
      components,
    },
  };

  const parsed = parseSpecYaml(specToYaml(draft));
  if (!parsed.ok) return { ok: false, issues: parsed.issues };
  return { ok: true, spec: parsed.spec, notes: notes.sort(compareUtf8) };
}
