import { normalizeRelativePath } from './paths.js';
import type { ComponentSpec, EnvironmentSpecV1 } from './schema.js';

export type NormalizedComponent = {
  name: string;
  type: 'container-service' | 'postgres';
  build: { context: string; dockerfile: string } | null;
  image: string | null;
  port: number;
  expose: 'public' | 'internal';
  size: 'auto' | 'xs' | 's' | 'm';
  healthCheck:
    | {
        kind: 'http';
        path: string;
        expectStatus: number;
        intervalSeconds: number;
        timeoutSeconds: number;
        startPeriodSeconds: number;
        healthyThreshold: number;
      }
    | { kind: 'postgres' };
  env: {
    name: string;
    source:
      | { kind: 'value'; value: string }
      | { kind: 'secretRef'; secret: string }
      | { kind: 'fromComponent'; component: string; output: string };
  }[];
  dependsOn: string[];
  postgres: { version: '17'; database: string; user: string; seedSqlFile: string | null } | null;
};

export type NormalizedSpec = {
  apiVersion: 'cloudforge.dev/v1';
  kind: 'EnvironmentSpec';
  name: string;
  description: string | null;
  target: string;
  region: string | null;
  ttlHours: number;
  planningProfile: 'minimal-cost' | 'balanced';
  constraints: { maxHourlyCostUsd: string | null; maxTotalCostUsd: string | null };
  components: NormalizedComponent[];
};

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Canonical decimal string: no leading zeros, no trailing fraction zeros (`"0.50"` becomes `"0.5"`). */
function normalizeDecimal(value: string): string {
  const [whole = '0', fraction = ''] = value.split('.');
  const integer = whole.replace(/^0+(?=\d)/, '');
  const trimmed = fraction.replace(/0+$/, '');
  return trimmed === '' ? integer : `${integer}.${trimmed}`;
}

/** Paths were validated by the schema, so normalization cannot fail. */
function path(p: string): string {
  const result = normalizeRelativePath(p);
  return result.ok ? result.path : p;
}

function normalizeComponent(c: ComponentSpec): NormalizedComponent {
  if (c.type === 'postgres') {
    return {
      name: c.name,
      type: 'postgres',
      build: null,
      image: null,
      port: 5432,
      expose: 'internal',
      size: c.size ?? 'auto',
      healthCheck: { kind: 'postgres' },
      env: [],
      dependsOn: [],
      postgres: {
        version: '17',
        database: c.postgres.database ?? 'app',
        user: c.postgres.user ?? 'app',
        seedSqlFile: c.postgres.seed ? path(c.postgres.seed.sqlFile) : null,
      },
    };
  }
  const health = c.healthCheck;
  return {
    name: c.name,
    type: 'container-service',
    build: c.build
      ? { context: path(c.build.context), dockerfile: path(c.build.dockerfile ?? 'Dockerfile') }
      : null,
    image: c.image ?? null,
    port: c.port,
    expose: c.expose ?? 'internal',
    size: c.size ?? 'auto',
    healthCheck: {
      kind: 'http',
      path: health?.path ?? '/',
      expectStatus: health?.expectStatus ?? 200,
      intervalSeconds: health?.intervalSeconds ?? 5,
      timeoutSeconds: health?.timeoutSeconds ?? 3,
      startPeriodSeconds: health?.startPeriodSeconds ?? 20,
      healthyThreshold: health?.healthyThreshold ?? 2,
    },
    env: Object.entries(c.env ?? {})
      .map(([name, source]) => ({
        name,
        source:
          'value' in source
            ? { kind: 'value' as const, value: source.value }
            : 'secretRef' in source
              ? { kind: 'secretRef' as const, secret: source.secretRef }
              : {
                  kind: 'fromComponent' as const,
                  component: source.fromComponent.name,
                  output: source.fromComponent.output,
                },
      }))
      .sort((a, b) => byString(a.name, b.name)),
    dependsOn: [...new Set(c.dependsOn ?? [])].sort(byString),
    postgres: null,
  };
}

/**
 * Applies defaults and canonical ordering to a valid spec. Pure and deterministic: equal specs in any
 * key or list order give equal output, which is the input of `specDigest`.
 *
 * @see docs/specs/ENV_SPEC.md#6-normalization
 */
export function normalizeSpec(spec: EnvironmentSpecV1): NormalizedSpec {
  const { constraints } = spec.spec;
  return {
    apiVersion: 'cloudforge.dev/v1',
    kind: 'EnvironmentSpec',
    name: spec.metadata.name,
    description: spec.metadata.description ?? null,
    target: spec.spec.target,
    region: spec.spec.region ?? null,
    ttlHours: spec.spec.ttl?.hours ?? 24,
    planningProfile: spec.spec.planningProfile ?? 'minimal-cost',
    constraints: {
      maxHourlyCostUsd:
        constraints?.maxHourlyCostUsd === undefined ? null : normalizeDecimal(constraints.maxHourlyCostUsd),
      maxTotalCostUsd:
        constraints?.maxTotalCostUsd === undefined ? null : normalizeDecimal(constraints.maxTotalCostUsd),
    },
    components: spec.spec.components.map(normalizeComponent).sort((a, b) => byString(a.name, b.name)),
  };
}
