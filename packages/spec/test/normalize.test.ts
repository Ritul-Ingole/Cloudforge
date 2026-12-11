/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import { normalizeSpec, parseSpecYaml } from '../src/index.js';
import type { EnvironmentSpecV1 } from '../src/index.js';
import { baseSpec, fixture } from './helpers.js';

const golden = import.meta.glob<string>('./golden/notes-local.normalized.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

function parseOk(text: string): EnvironmentSpecV1 {
  const result = parseSpecYaml(text);
  if (!result.ok) throw new Error(`invalid spec: ${JSON.stringify(result.issues)}`);
  return result.spec;
}

const MINIMAL_SPEC = (extra: Record<string, unknown> = {}, component: Record<string, unknown> = {}) => ({
  apiVersion: 'cloudforge.dev/v1',
  kind: 'EnvironmentSpec',
  metadata: { name: 'demo' },
  spec: {
    target: 'local',
    ...extra,
    components: [
      { name: 'api', type: 'container-service', build: { context: 'api' }, port: 8080, ...component },
    ],
  },
});

const normalize = (value: unknown) => normalizeSpec(parseOk(JSON.stringify(value)));

describe('T-SPEC-02 normalization golden', () => {
  it('matches the committed golden for notes-local.yaml', () => {
    const goldenText = Object.values(golden)[0];
    expect(goldenText).toBeDefined();
    expect(normalizeSpec(parseOk(fixture('notes-local.yaml')))).toEqual(JSON.parse(goldenText ?? '{}'));
  });

  it('produces JSON-safe output (no undefined values) for every valid fixture', () => {
    for (const name of [
      'notes-local',
      'notes-sim',
      'notes-aws',
      'notes-aws-too-cheap',
      'secret-literal',
      'cycle',
    ]) {
      const normalized = normalizeSpec(parseOk(fixture(`${name}.yaml`)));
      expect(JSON.parse(JSON.stringify(normalized))).toEqual(normalized);
    }
  });
});

describe('T-SPEC-02 defaults (ENV_SPEC section 6)', () => {
  it('fills every default for a minimal spec', () => {
    expect(normalize(MINIMAL_SPEC())).toEqual({
      apiVersion: 'cloudforge.dev/v1',
      kind: 'EnvironmentSpec',
      name: 'demo',
      description: null,
      target: 'local',
      region: null,
      ttlHours: 24,
      planningProfile: 'minimal-cost',
      constraints: { maxHourlyCostUsd: null, maxTotalCostUsd: null },
      components: [
        {
          name: 'api',
          type: 'container-service',
          build: { context: 'api', dockerfile: 'Dockerfile' },
          image: null,
          port: 8080,
          expose: 'internal',
          size: 'auto',
          healthCheck: {
            kind: 'http',
            path: '/',
            expectStatus: 200,
            intervalSeconds: 5,
            timeoutSeconds: 3,
            startPeriodSeconds: 20,
            healthyThreshold: 2,
          },
          env: [],
          dependsOn: [],
          postgres: null,
        },
      ],
    });
  });

  it('keeps explicit values instead of defaults', () => {
    const n = normalize(
      MINIMAL_SPEC(
        {
          region: 'ap-south-1',
          ttl: { hours: 2 },
          planningProfile: 'balanced',
          constraints: { maxHourlyCostUsd: '0.10', maxTotalCostUsd: '5' },
        },
        {
          expose: 'public',
          size: 'm',
          build: { context: 'api', dockerfile: 'docker/Dockerfile.dev' },
          healthCheck: {
            path: '/ready',
            expectStatus: 204,
            intervalSeconds: 10,
            timeoutSeconds: 5,
            startPeriodSeconds: 0,
            healthyThreshold: 3,
          },
        },
      ),
    );
    expect(n).toMatchObject({ region: 'ap-south-1', ttlHours: 2, planningProfile: 'balanced' });
    expect(n.components[0]).toMatchObject({
      expose: 'public',
      size: 'm',
      build: { context: 'api', dockerfile: 'docker/Dockerfile.dev' },
      healthCheck: {
        path: '/ready',
        expectStatus: 204,
        intervalSeconds: 10,
        timeoutSeconds: 5,
        startPeriodSeconds: 0,
        healthyThreshold: 3,
      },
    });
  });

  it('uses the image and no build for image components', () => {
    const n = normalize(MINIMAL_SPEC({}, { build: undefined, image: 'nginx:1.27' }));
    expect(n.components[0]).toMatchObject({ build: null, image: 'nginx:1.27' });
  });

  it('gives postgres its fixed values and defaults', () => {
    const n = normalize({
      ...MINIMAL_SPEC(),
      spec: { target: 'local', components: [{ name: 'db', type: 'postgres', postgres: { version: '17' } }] },
    });
    expect(n.components[0]).toEqual({
      name: 'db',
      type: 'postgres',
      build: null,
      image: null,
      port: 5432,
      expose: 'internal',
      size: 'auto',
      healthCheck: { kind: 'postgres' },
      env: [],
      dependsOn: [],
      postgres: { version: '17', database: 'app', user: 'app', seedSqlFile: null },
    });
  });
});

describe('T-SPEC-02 canonical forms', () => {
  it.each([
    ['0.50', '0.5'],
    ['10', '10'],
    ['10.00', '10'],
    ['010.500', '10.5'],
    ['0.100', '0.1'],
    ['0.001', '0.001'],
    ['000.250', '0.25'],
    ['1.000001', '1.000001'],
  ])('normalizes decimal "%s" to "%s"', (input, expected) => {
    const n = normalize(MINIMAL_SPEC({ constraints: { maxHourlyCostUsd: input, maxTotalCostUsd: input } }));
    expect(n.constraints).toEqual({ maxHourlyCostUsd: expected, maxTotalCostUsd: expected });
  });

  it('normalizes paths (./ prefixes, double slashes, trailing slashes)', () => {
    const n = normalize(
      MINIMAL_SPEC({}, { build: { context: './services//api/', dockerfile: './docker/./Dockerfile' } }),
    );
    expect(n.components[0]?.build).toEqual({ context: 'services/api', dockerfile: 'docker/Dockerfile' });
    expect(normalize(MINIMAL_SPEC({}, { build: { context: '.' } })).components[0]?.build?.context).toBe('.');
    expect(normalize(MINIMAL_SPEC({}, { build: { context: './' } })).components[0]?.build?.context).toBe('.');
  });

  it('sorts and deduplicates dependsOn, sorts env by name and components by name', () => {
    const spec = {
      ...MINIMAL_SPEC(),
      spec: {
        target: 'local',
        components: [
          {
            name: 'zeta',
            type: 'container-service',
            build: { context: 'z' },
            port: 8002,
            dependsOn: ['b', 'a', 'b', 'a'],
            env: {
              B: { value: '2' },
              A: { secretRef: 'my-secret' },
              C: { fromComponent: { name: 'b', output: 'internalUrl' } },
            },
          },
          { name: 'alpha', type: 'container-service', build: { context: 'a' }, port: 8001 },
        ],
      },
    };
    const n = normalize(spec);
    expect(n.components.map((c) => c.name)).toEqual(['alpha', 'zeta']);
    const zeta = n.components[1];
    expect(zeta?.dependsOn).toEqual(['a', 'b']);
    expect(zeta?.env).toEqual([
      { name: 'A', source: { kind: 'secretRef', secret: 'my-secret' } },
      { name: 'B', source: { kind: 'value', value: '2' } },
      { name: 'C', source: { kind: 'fromComponent', component: 'b', output: 'internalUrl' } },
    ]);
  });
});

/** Small seeded generator so the permutation checks are reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}

/** Reorders components, env keys, dependsOn entries (adding duplicates) and top-level keys. */
function permute(value: unknown, random: () => number): unknown {
  const spec = structuredClone(value) as Record<string, unknown> & {
    spec: { components: Record<string, unknown>[] };
  };
  spec.spec.components = shuffle(spec.spec.components, random).map((component) => {
    const copy = { ...component };
    if (copy['env']) copy['env'] = Object.fromEntries(shuffle(Object.entries(copy['env']), random));
    if (copy['dependsOn'])
      copy['dependsOn'] = shuffle(
        [...(copy['dependsOn'] as string[]), ...(copy['dependsOn'] as string[])],
        random,
      );
    return Object.fromEntries(shuffle(Object.entries(copy), random));
  });
  spec.spec = Object.fromEntries(shuffle(Object.entries(spec.spec), random)) as typeof spec.spec;
  return Object.fromEntries(shuffle(Object.entries(spec), random));
}

describe('T-SPEC-02 permutation invariance', () => {
  it('gives equal normalized output for 300 seeded reorderings of notes-local', () => {
    const base = baseSpec();
    const expected = normalizeSpec(parseOk(JSON.stringify(base)));
    for (let seed = 1; seed <= 300; seed++) {
      const shuffled = permute(base, rng(seed));
      expect(normalizeSpec(parseOk(JSON.stringify(shuffled))), `seed ${String(seed)}`).toEqual(expected);
    }
  });

  it('is not trivially constant: different specs normalize differently', () => {
    const a = normalizeSpec(parseOk(fixture('notes-local.yaml')));
    const b = normalizeSpec(parseOk(fixture('notes-sim.yaml')));
    expect(a).not.toEqual(b);
  });
});
