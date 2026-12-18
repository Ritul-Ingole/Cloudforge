import { EnvironmentSpecV1Schema, normalizeSpec } from '@cloudforge/spec';
import type { EnvironmentSpecV1, NormalizedSpec } from '@cloudforge/spec';
import fc from 'fast-check';
import { PROPERTY_SEED } from './stages/helpers.js';

/**
 * fast-check generators for schema-valid environment specs within the limits of ENV_SPEC: 1 to 6 components,
 * valid names, unique ports, references only to earlier components (so there is no cycle), at most 3 env entries.
 * They never produce URL-like or secret-shaped literals: env names avoid SECRET/TOKEN/PASSWORD/PRIVATE_KEY/API_KEY
 * and literal values come from a fixed list of plain words.
 */
export type Flavor = 'local' | 'sim' | 'aws';

const COMPONENT_NAME = fc.stringMatching(/^[a-z][a-z0-9]{0,16}[a-z0-9]$/);
const ENV_NAMES = ['OPT_A', 'OPT_B', 'OPT_C', 'OPT_D', 'FLAG_E', 'FLAG_F', 'MODE_G', 'LEVEL_H'] as const;
export const LITERAL_WORDS = ['alpha', 'beta', 'on', 'off', 'v1', 'blue', '42'] as const;
const POSTGRES_OUTPUTS = ['host', 'port', 'database', 'user', 'password', 'connectionUrl'] as const;

const componentPlan = fc.record({
  isDb: fc.boolean(),
  size: fc.constantFrom(undefined, 'auto' as const, 'xs' as const, 's' as const, 'm' as const),
  expose: fc.constantFrom(undefined, 'public' as const, 'internal' as const),
  withImage: fc.boolean(),
  withHealth: fc.boolean(),
  withSeed: fc.boolean(),
  database: fc.constantFrom(undefined, 'app', 'notes_db'),
  deps: fc.array(fc.nat(), { maxLength: 3 }),
  env: fc.uniqueArray(
    fc.record({
      key: fc.constantFrom(...ENV_NAMES),
      kind: fc.constantFrom('value', 'secret', 'ref'),
      word: fc.constantFrom(...LITERAL_WORDS),
      target: fc.nat(),
      pick: fc.nat(),
    }),
    {
      selector: (e) => e.key,
      maxLength: 3,
    },
  ),
});

type Plan = {
  names: string[];
  ports: number[];
  components: (typeof componentPlan extends fc.Arbitrary<infer T> ? T : never)[];
  ttl: number;
  profile: 'minimal-cost' | 'balanced' | undefined;
  maxHourly: string | undefined;
};

function build(flavor: Flavor, plan: Plan): EnvironmentSpecV1 {
  const nameAt = (i: number) => plan.names[i] ?? 'x';
  // On aws every port must be unique and Postgres uses 5432, so only the first database stays a database.
  const firstDb = plan.components.slice(0, plan.names.length).findIndex((c) => c.isDb);
  const isDb = (i: number) => plan.components[i]?.isDb === true && (flavor !== 'aws' || i === firstDb);
  const components = plan.names.map((name, i) => {
    const c = plan.components[i];
    if (c === undefined) throw new Error('plan has too few components');
    const size = c.size === undefined ? {} : { size: c.size };
    if (isDb(i)) {
      return {
        name,
        type: 'postgres' as const,
        postgres: {
          version: '17' as const,
          ...(c.database === undefined ? {} : { database: c.database }),
          ...(c.withSeed ? { seed: { sqlFile: 'db/seed.sql' } } : {}),
        },
        ...size,
      };
    }
    const env: Record<
      string,
      { value: string } | { secretRef: string } | { fromComponent: { name: string; output: string } }
    > = {};
    for (const e of c.env) {
      if (e.kind === 'ref' && i > 0) {
        const t = e.target % i;
        env[e.key] = {
          fromComponent: {
            name: nameAt(t),
            output: isDb(t) ? (POSTGRES_OUTPUTS[e.pick % POSTGRES_OUTPUTS.length] ?? 'host') : 'internalUrl',
          },
        };
      } else if (e.kind === 'secret') env[e.key] = { secretRef: 'demo-api-token' };
      else env[e.key] = { value: e.word };
    }
    const deps = i === 0 ? [] : [...new Set(c.deps.map((d) => nameAt(d % i)))];
    return {
      name,
      type: 'container-service' as const,
      ...(c.withImage ? { image: 'registry.example/app:1' } : { build: { context: `src/${name}` } }),
      port: plan.ports[i] ?? 3000 + i,
      ...(c.expose === undefined ? {} : { expose: c.expose }),
      ...size,
      ...(c.withHealth ? { healthCheck: { path: '/healthz' } } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(deps.length > 0 ? { dependsOn: deps } : {}),
    };
  });
  const target = flavor === 'aws' ? 'aws-sandbox' : flavor === 'sim' ? 'sim' : 'local';
  return EnvironmentSpecV1Schema.parse({
    apiVersion: 'cloudforge.dev/v1',
    kind: 'EnvironmentSpec',
    metadata: { name: 'gen-env' },
    spec: {
      target,
      ...(flavor === 'aws' ? { region: 'ap-south-1' } : {}),
      ttl: { hours: plan.ttl },
      ...(plan.profile === undefined ? {} : { planningProfile: plan.profile }),
      ...(plan.maxHourly === undefined ? {} : { constraints: { maxHourlyCostUsd: plan.maxHourly } }),
      components,
    },
  });
}

/** Valid parsed specs (`EnvironmentSpecV1`) for a target flavor. */
export const arbEnvSpec = (flavor: Flavor): fc.Arbitrary<EnvironmentSpecV1> =>
  fc
    .record({
      names: fc.uniqueArray(COMPONENT_NAME, { minLength: 1, maxLength: 6 }),
      ports: fc.uniqueArray(
        fc.integer({ min: 1024, max: 65_535 }).filter((p) => p !== 5432),
        { minLength: 6, maxLength: 6 },
      ),
      components: fc.array(componentPlan, { minLength: 6, maxLength: 6 }),
      ttl: fc.integer({ min: 1, max: 72 }),
      profile: fc.constantFrom(undefined, 'minimal-cost' as const, 'balanced' as const),
      maxHourly: fc.constantFrom(undefined, '0.05', '1'),
    })
    .map((plan) => build(flavor, plan));

/** Valid normalized specs for a target flavor. */
export const arbNormalizedSpec = (flavor: Flavor): fc.Arbitrary<NormalizedSpec> =>
  arbEnvSpec(flavor).map((s) => normalizeSpec(s));

export const arbFlavor: fc.Arbitrary<Flavor> = fc.constantFrom(
  'local' as const,
  'sim' as const,
  'aws' as const,
);

/** Like `assertProperty` of stages/helpers but with a chosen run count. The failing seed is printed. */
export function assertRuns<T>(property: fc.IProperty<T>, numRuns: number): void {
  try {
    fc.assert(property, { seed: PROPERTY_SEED, numRuns });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Property failed (seed ${String(PROPERTY_SEED)}, numRuns ${String(numRuns)}):\n${message}`,
      {
        cause: error,
      },
    );
  }
}
