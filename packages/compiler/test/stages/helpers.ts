import { readFileSync } from 'node:fs';
import path from 'node:path';
import fc from 'fast-check';
import { TargetConfigSchema, type TargetKind } from '@cloudforge/contracts';
import { normalizeSpec, parseSpecYaml } from '@cloudforge/spec';
import type { NormalizedComponent, NormalizedSpec } from '@cloudforge/spec';
import type { CompileInput } from '../../src/types.js';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');

/** Reads and normalizes one of the specs under fixtures/specs. */
export function fixtureSpec(name: string): NormalizedSpec {
  const parsed = parseSpecYaml(readFileSync(path.join(repoRoot, 'fixtures', 'specs', name), 'utf8'));
  if (!parsed.ok) throw new Error(`fixture ${name} is invalid: ${JSON.stringify(parsed.issues)}`);
  return normalizeSpec(parsed.spec);
}

type ComponentOptions = {
  type?: 'container-service' | 'postgres';
  port?: number;
  dependsOn?: string[];
  env?: NormalizedComponent['env'];
};

/** A normalized component with the defaults the normalizer would give it. */
export function component(name: string, options: ComponentOptions = {}): NormalizedComponent {
  const type = options.type ?? 'container-service';
  const base = { name, size: 'auto' as const, expose: 'internal' as const, image: null };
  if (type === 'postgres') {
    return {
      ...base,
      type,
      build: null,
      port: options.port ?? 5432,
      healthCheck: { kind: 'postgres' },
      env: [],
      dependsOn: options.dependsOn ?? [],
      postgres: { version: '17', database: 'app', user: 'app', seedSqlFile: null },
    };
  }
  return {
    ...base,
    type,
    build: { context: name, dockerfile: 'Dockerfile' },
    port: options.port ?? 8080,
    healthCheck: {
      kind: 'http',
      path: '/',
      expectStatus: 200,
      intervalSeconds: 5,
      timeoutSeconds: 3,
      startPeriodSeconds: 20,
      healthyThreshold: 2,
    },
    env: options.env ?? [],
    dependsOn: options.dependsOn ?? [],
    postgres: null,
  };
}

export const ref = (
  name: string,
  target: string,
  output = 'internalUrl',
): NormalizedComponent['env'][number] => ({
  name,
  source: { kind: 'fromComponent', component: target, output },
});
export const secret = (name: string, secretName: string): NormalizedComponent['env'][number] => ({
  name,
  source: { kind: 'secretRef', secret: secretName },
});

export function specOf(
  components: NormalizedComponent[],
  overrides: Partial<Pick<NormalizedSpec, 'target' | 'region'>> = {},
): NormalizedSpec {
  return {
    apiVersion: 'cloudforge.dev/v1',
    kind: 'EnvironmentSpec',
    name: 'demo',
    description: null,
    target: overrides.target ?? 'local',
    region: overrides.region ?? null,
    ttlHours: 24,
    planningProfile: 'minimal-cost',
    constraints: { maxHourlyCostUsd: null, maxTotalCostUsd: null },
    components,
  };
}

export function targetOf(
  kind: TargetKind,
  overrides: Partial<CompileInput['target']> = {},
): CompileInput['target'] {
  return {
    id: '00000000-0000-7000-8000-000000000001',
    name: 'local',
    kind,
    enabled: true,
    configVersion: 1,
    config: TargetConfigSchema.parse({ kind: 'simulated' }),
    ...overrides,
  };
}

/** Fixed seed and bounded run count for every property test. A failure message includes the seed. */
export const PROPERTY_SEED = 20_270_106;
export const NUM_RUNS = 200;

export function assertProperty<T>(property: fc.IProperty<T>): void {
  try {
    fc.assert(property, { seed: PROPERTY_SEED, numRuns: NUM_RUNS });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Property failed (seed ${String(PROPERTY_SEED)}, numRuns ${String(NUM_RUNS)}):\n${message}`,
      {
        cause: error,
      },
    );
  }
}
