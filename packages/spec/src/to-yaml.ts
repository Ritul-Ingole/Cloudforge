import { stringify } from 'yaml';
import type { ComponentSpec, EnvironmentSpecV1 } from './schema.js';

/** Drops undefined values while keeping the insertion order of the rest. */
function defined(object: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

function componentToObject(c: ComponentSpec): Record<string, unknown> {
  if (c.type === 'postgres') {
    return defined({
      name: c.name,
      type: c.type,
      postgres: defined({
        version: c.postgres.version,
        database: c.postgres.database,
        user: c.postgres.user,
        seed: c.postgres.seed ? { sqlFile: c.postgres.seed.sqlFile } : undefined,
      }),
      expose: c.expose,
      size: c.size,
    });
  }
  return defined({
    name: c.name,
    type: c.type,
    build: c.build ? defined({ context: c.build.context, dockerfile: c.build.dockerfile }) : undefined,
    image: c.image,
    port: c.port,
    expose: c.expose,
    size: c.size,
    healthCheck: c.healthCheck
      ? defined({
          path: c.healthCheck.path,
          expectStatus: c.healthCheck.expectStatus,
          intervalSeconds: c.healthCheck.intervalSeconds,
          timeoutSeconds: c.healthCheck.timeoutSeconds,
          startPeriodSeconds: c.healthCheck.startPeriodSeconds,
          healthyThreshold: c.healthCheck.healthyThreshold,
        })
      : undefined,
    env: c.env
      ? Object.fromEntries(
          Object.entries(c.env).map(([name, source]) => [
            name,
            'fromComponent' in source
              ? { fromComponent: { name: source.fromComponent.name, output: source.fromComponent.output } }
              : { ...source },
          ]),
        )
      : undefined,
    dependsOn: c.dependsOn ? [...c.dependsOn] : undefined,
  });
}

/**
 * Serializes a spec to YAML with a fixed key order (apiVersion, kind, metadata, spec) and no aliases,
 * so the output always parses again. Used by the draft generator and AI proposals.
 */
export function specToYaml(spec: EnvironmentSpecV1): string {
  const s = spec.spec;
  const document = {
    apiVersion: spec.apiVersion,
    kind: spec.kind,
    metadata: defined({ name: spec.metadata.name, description: spec.metadata.description }),
    spec: defined({
      target: s.target,
      region: s.region,
      ttl: s.ttl ? defined({ hours: s.ttl.hours }) : undefined,
      planningProfile: s.planningProfile,
      constraints: s.constraints
        ? defined({
            maxHourlyCostUsd: s.constraints.maxHourlyCostUsd,
            maxTotalCostUsd: s.constraints.maxTotalCostUsd,
          })
        : undefined,
      components: s.components.map(componentToObject),
    }),
  };
  return stringify(document, { lineWidth: 0, aliasDuplicateObjects: false, sortMapEntries: false });
}
