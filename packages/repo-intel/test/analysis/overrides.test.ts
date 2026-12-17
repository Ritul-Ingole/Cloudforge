import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  AnalysisResultSchema,
  ComponentOverridesDocSchema,
  FIELD_CONFIDENCE_KEYS,
  MAX_OVERRIDE_COMPONENTS,
  MAX_OVERRIDE_EDGE_CHANGES,
  MAX_OVERRIDE_ENV_ENTRIES,
  type AnalysisResult,
  type ComponentOverridesDoc,
} from '@cloudforge/contracts';
import { applyOverrides, draftSpecFromAnalysis } from '../../src/index.js';
import { FIXTURE_NAMES, analyzeFixture } from './helpers/fixtures.js';
import { assertProperty, deepFreeze, overridesDoc, structureProblems } from './helpers/arbitraries.js';

const results = Object.fromEntries(
  await Promise.all(FIXTURE_NAMES.map(async (n) => [n, await analyzeFixture(n)] as const)),
) as Record<(typeof FIXTURE_NAMES)[number], AnalysisResult>;

const EMPTY: ComponentOverridesDoc = { components: {}, edges: { add: [], remove: [] } };
const doc = (parts: Partial<ComponentOverridesDoc>): ComponentOverridesDoc =>
  ComponentOverridesDocSchema.parse({ ...EMPTY, ...parts });

const apply = (name: (typeof FIXTURE_NAMES)[number], parts: Partial<ComponentOverridesDoc>) =>
  AnalysisResultSchema.parse(applyOverrides(deepFreeze(structuredClone(results[name])), doc(parts)));
const component = (r: AnalysisResult, name: string) => {
  const c = r.components.find((x) => x.name === name);
  if (!c) throw new Error(`no component ${name}`);
  return c;
};
const codes = (r: AnalysisResult) => r.findings.map((f) => f.code);

describe('applyOverrides: identity', () => {
  it.each(FIXTURE_NAMES)(
    'T-REPO-01: empty overrides leave the analysis of %s equal to its golden',
    (name) => {
      expect(apply(name, {})).toEqual(results[name]);
    },
  );
});

describe('applyOverrides: field replacement', () => {
  it('T-REPO-08: replaces port, expose and health path, sets confidence high and adds override evidence', () => {
    const r = apply('compose-basic', {
      components: { web: { port: 4000, expose: 'internal', healthPath: '/up' } },
    });
    const web = component(r, 'web');
    expect(web).toMatchObject({ port: 4000, expose: 'internal', healthCheck: { path: '/up' } });
    expect(web.fieldConfidence).toMatchObject({ port: 'high', expose: 'high', healthCheck: 'high' });
    expect(web.confidence).toBe('high');
    const notes = r.evidence.filter((e) => e.file === 'overrides');
    expect(notes.map((e) => e.pointer)).toEqual([
      '/components/web/expose',
      '/components/web/healthPath',
      '/components/web/port',
    ]);
    for (const e of notes) expect(web.evidence).toContain(e.id);
  });

  it('T-REPO-08: lowers nothing and raises the component confidence once low fields are replaced', () => {
    const before = component(results['node-single'], 'acme-hello-svc');
    const r = apply('node-single', { components: { 'acme-hello-svc': { healthPath: '/ok', port: 9000 } } });
    expect(before.fieldConfidence.healthCheck).toBe('low');
    expect(component(r, 'acme-hello-svc').fieldConfidence).toMatchObject({
      healthCheck: 'high',
      port: 'high',
    });
  });

  it('T-REPO-08: replaces the build', () => {
    const r = apply('demo-notes', {
      components: { api: { build: { context: 'srv', dockerfile: 'Dockerfile.prod' } } },
    });
    expect(component(r, 'api').build).toEqual({ context: 'srv', dockerfile: 'Dockerfile.prod' });
    expect(component(r, 'api').fieldConfidence.build).toBe('high');
  });

  it('T-REPO-08: changes a service into postgres and back without leaving container fields behind', () => {
    const pg = component(apply('demo-notes', { components: { web: { type: 'postgres' } } }), 'web');
    expect(pg).toMatchObject({
      type: 'postgres',
      build: null,
      healthCheck: null,
      env: [],
      expose: 'internal',
      postgres: { database: 'app', user: 'app' },
    });
    expect(Object.keys(pg.fieldConfidence).sort()).toEqual(['expose', 'port', 'postgres', 'type']);
    const svc = component(apply('demo-notes', { components: { db: { type: 'container-service' } } }), 'db');
    expect(svc).toMatchObject({ type: 'container-service', postgres: null });
    expect(svc.fieldConfidence.postgres).toBeUndefined();
  });

  it('T-REPO-08: ignores container-only fields on a postgres component with a warning', () => {
    const r = apply('demo-notes', {
      components: {
        db: { healthPath: '/x', build: { context: 'x', dockerfile: 'Y' }, env: { A: { value: '1' } } },
      },
    });
    expect(component(r, 'db')).toEqual(component(results['demo-notes'], 'db'));
    expect(
      r.findings.filter((f) => f.code === 'override.field_not_applicable').map((f) => f.meta?.['field']),
    ).toEqual(['build', 'env', 'healthPath']);
  });

  it('T-REPO-08: only uses documented fieldConfidence keys and keeps keys only for present values', () => {
    const r = apply('demo-notes', { components: { api: { env: { DATABASE_URL: { remove: true } } } } });
    const api = component(r, 'api');
    expect(api.env).toEqual([]);
    expect(api.fieldConfidence.env).toBeUndefined();
    for (const key of Object.keys(api.fieldConfidence))
      expect(FIELD_CONFIDENCE_KEYS as readonly string[]).toContain(key);
  });
});

describe('applyOverrides: env', () => {
  const env = (entries: NonNullable<ComponentOverridesDoc['components'][string]['env']>) =>
    apply('compose-basic', { components: { api: { env: entries } } });

  it('T-REPO-08: value, secretRef, fromComponent and remove', () => {
    const api = component(
      env({
        LOG_LEVEL: { value: 'debug' },
        NEW_SECRET: { secretRef: 'api-secret' },
        DATABASE_URL: { fromComponent: { name: 'db', output: 'connectionUrl' } },
        EXTRA: { remove: true },
      }),
      'api',
    );
    expect(api.env).toEqual([
      {
        name: 'DATABASE_URL',
        kind: 'reference',
        value: null,
        reference: { component: 'db', output: 'connectionUrl' },
      },
      { name: 'LOG_LEVEL', kind: 'literal', value: 'debug', reference: null },
      { name: 'NEW_SECRET', kind: 'requires_input', value: null, reference: null },
    ]);
    expect(api.fieldConfidence.env).toBe('high');
  });

  it('T-REPO-06: a secret-like override value is not stored and gives a warning', () => {
    const r = env({ API_TOKEN: { value: 'example-not-a-real-key' } });
    expect(component(r, 'api').env.find((e) => e.name === 'API_TOKEN')).toEqual({
      name: 'API_TOKEN',
      kind: 'requires_input',
      value: null,
      reference: null,
    });
    expect(codes(r)).toContain('analysis.secret_like_value');
    expect(JSON.stringify(r)).not.toContain('example-not-a-real-key');
  });

  it('T-REPO-08: a new fromComponent adds a reference edge and removing it again removes that edge', () => {
    const added = env({ CACHE_URL: { fromComponent: { name: 'web', output: 'internalUrl' } } });
    expect(added.edges).toContainEqual(
      expect.objectContaining({
        from: 'api',
        to: 'web',
        kind: 'reference',
        provenance: 'override',
        confidence: 'high',
      }),
    );
    const dropped = apply('compose-basic', { components: { web: { env: { API_URL: { remove: true } } } } });
    expect(dropped.edges.filter((e) => e.from === 'web' && e.to === 'api').map((e) => e.kind)).toEqual([
      'dependsOn',
    ]);
  });

  it('T-REPO-08: an env reference to an unknown component becomes requires_input with a warning', () => {
    const r = env({ X: { fromComponent: { name: 'ghost', output: 'internalUrl' } } });
    expect(component(r, 'api').env.find((e) => e.name === 'X')?.kind).toBe('requires_input');
    expect(r.findings).toContainEqual(
      expect.objectContaining({ code: 'override.unknown_component', meta: { component: 'ghost' } }),
    );
  });
});

describe('applyOverrides: exclude, edges, unknown names', () => {
  it('T-REPO-08: excluding a component removes it, its edges, its suggestions and references to it', () => {
    const r = apply('compose-basic', { components: { db: { exclude: true } } });
    expect(r.components.map((c) => c.name)).toEqual(['api', 'web']);
    expect(r.edges.map((e) => `${e.from}->${e.to}`)).toEqual(['web->api', 'web->api']);
    expect(component(r, 'api').env.find((e) => e.name === 'DATABASE_URL')).toEqual({
      name: 'DATABASE_URL',
      kind: 'requires_input',
      value: null,
      reference: null,
    });
    expect(codes(r)).toContain('override.dangling_reference');
    expect(apply('node-single', { components: { 'acme-hello-svc': { exclude: true } } }).suggestions).toEqual(
      [],
    );
  });

  it('T-REPO-08: excluding every component leaves no components', () => {
    const r = apply('demo-notes', {
      components: { api: { exclude: true }, db: { exclude: true }, web: { exclude: true } },
    });
    expect(r.components).toEqual([]);
    expect(r.edges).toEqual([]);
    expect(r.evidence).toEqual([]);
  });

  it('T-REPO-08: adds a dependsOn edge with provenance override and high confidence', () => {
    const r = apply('demo-notes', { edges: { add: [{ from: 'web', to: 'db' }], remove: [] } });
    expect(r.edges.find((e) => e.from === 'web' && e.to === 'db')).toMatchObject({
      kind: 'dependsOn',
      provenance: 'override',
      confidence: 'high',
    });
    expect(r.evidence.find((e) => e.file === 'overrides')?.pointer).toBe('/edges/add/0');
  });

  it('T-REPO-08: removes every edge between a pair, and removals run before additions', () => {
    const removed = apply('demo-notes', { edges: { add: [], remove: [{ from: 'api', to: 'db' }] } });
    expect(removed.edges.some((e) => e.from === 'api' && e.to === 'db')).toBe(false);
    const both = apply('demo-notes', {
      edges: { remove: [{ from: 'api', to: 'db' }], add: [{ from: 'api', to: 'db' }] },
    });
    expect(
      both.edges.filter((e) => e.from === 'api' && e.to === 'db').map((e) => `${e.kind}/${e.provenance}`),
    ).toEqual(['dependsOn/override']);
  });

  it('T-REPO-08: an unknown component name gives warning override.unknown_component and changes nothing else', () => {
    const r = apply('demo-notes', {
      components: { ghost: { port: 1 } },
      edges: { add: [{ from: 'api', to: 'nope' }], remove: [{ from: 'nope', to: 'db' }] },
    });
    expect(
      r.findings.filter((f) => f.code === 'override.unknown_component').map((f) => f.meta?.['component']),
    ).toEqual(['ghost', 'nope', 'nope']);
    expect(r.findings.every((f) => f.code === 'override.unknown_component')).toBe(true);
    expect({ ...r, findings: [] }).toEqual({ ...results['demo-notes'], findings: [] });
  });
});

describe('applyOverrides: cycles', () => {
  it('T-REPO-07: removing one edge of the cycle in cycle-manifest clears analysis.dependency_cycle', () => {
    expect(codes(results['cycle-manifest'])).toContain('analysis.dependency_cycle');
    const r = apply('cycle-manifest', { edges: { add: [], remove: [{ from: 'b', to: 'a' }] } });
    expect(codes(r)).not.toContain('analysis.dependency_cycle');
    expect(draftSpecFromAnalysis(r, { name: 'cycle-fixed', target: 'local' })).toMatchObject({ ok: true });
  });

  it('T-REPO-07: an added edge creates a cycle finding with the path, and a second application does not duplicate it', () => {
    const once = apply('demo-notes', { edges: { add: [{ from: 'db', to: 'web' }], remove: [] } });
    const cycles = once.findings.filter((f) => f.code === 'analysis.dependency_cycle');
    expect(cycles).toHaveLength(1);
    expect(cycles[0]?.meta).toEqual({ cycle: ['api', 'db', 'web', 'api'] });
    const twice = applyOverrides(once, doc({ components: { api: { port: 9000 } } }));
    expect(twice.findings.filter((f) => f.code === 'analysis.dependency_cycle')).toHaveLength(1);
  });

  it('T-REPO-07: the cycle in cycle-manifest is still reported as a, b, a when overrides do not touch it', () => {
    const r = apply('cycle-manifest', { components: { a: { port: 9000 } } });
    expect(r.findings.find((f) => f.code === 'analysis.dependency_cycle')?.meta).toEqual({
      cycle: ['a', 'b', 'a'],
    });
  });
});

describe('ComponentOverridesDocSchema', () => {
  const component = { port: 8080 };
  const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

  it('accepts a valid document and the empty document', () => {
    expect(ComponentOverridesDocSchema.safeParse(EMPTY).success).toBe(true);
    expect(
      ComponentOverridesDocSchema.safeParse({
        components: { api: { exclude: true, env: { A: { remove: true } } } },
        edges: { add: [], remove: [] },
      }).success,
    ).toBe(true);
  });

  it('allows exactly 20 components and rejects 21', () => {
    const make = (n: number) => ({
      components: Object.fromEntries(many(n, (i) => [`c${String(i)}`, component])),
      edges: { add: [], remove: [] },
    });
    expect(MAX_OVERRIDE_COMPONENTS).toBe(20);
    expect(ComponentOverridesDocSchema.safeParse(make(20)).success).toBe(true);
    expect(ComponentOverridesDocSchema.safeParse(make(21)).success).toBe(false);
  });

  it('allows exactly 50 env entries per component and rejects 51', () => {
    const make = (n: number) => ({
      components: { api: { env: Object.fromEntries(many(n, (i) => [`E${String(i)}`, { value: 'x' }])) } },
      edges: { add: [], remove: [] },
    });
    expect(MAX_OVERRIDE_ENV_ENTRIES).toBe(50);
    expect(ComponentOverridesDocSchema.safeParse(make(50)).success).toBe(true);
    expect(ComponentOverridesDocSchema.safeParse(make(51)).success).toBe(false);
  });

  it('allows exactly 50 edge changes in total and rejects 51', () => {
    const edge = (i: number) => ({ from: `a${String(i)}`, to: 'b' });
    const make = (add: number, remove: number) => ({
      components: {},
      edges: { add: many(add, edge), remove: many(remove, edge) },
    });
    expect(MAX_OVERRIDE_EDGE_CHANGES).toBe(50);
    expect(ComponentOverridesDocSchema.safeParse(make(50, 0)).success).toBe(true);
    expect(ComponentOverridesDocSchema.safeParse(make(25, 25)).success).toBe(true);
    expect(ComponentOverridesDocSchema.safeParse(make(26, 25)).success).toBe(false);
    expect(ComponentOverridesDocSchema.safeParse(make(0, 51)).success).toBe(false);
  });

  it.each([
    ['at the top level', { ...EMPTY, extra: 1 }],
    ['in a component', { components: { api: { port: 1, bogus: true } }, edges: EMPTY.edges }],
    ['in edges', { components: {}, edges: { add: [], remove: [], other: [] } }],
    ['in an edge', { components: {}, edges: { add: [{ from: 'a', to: 'b', kind: 'x' }], remove: [] } }],
    [
      'in build',
      { components: { api: { build: { context: 'a', dockerfile: 'b', extra: 1 } } }, edges: EMPTY.edges },
    ],
    [
      'in an env override',
      { components: { api: { env: { A: { value: 'x', extra: 1 } } } }, edges: EMPTY.edges },
    ],
  ])('rejects unknown fields %s', (_label, input) => {
    expect(ComponentOverridesDocSchema.safeParse(input).success).toBe(false);
  });

  it.each([
    ['port 0', { port: 0 }],
    ['port 65536', { port: 65_536 }],
    ['fractional port', { port: 1.5 }],
    ['health path without slash', { healthPath: 'x' }],
    ['bad expose', { expose: 'world' }],
    ['bad type', { type: 'redis' }],
    ['remove: false', { env: { A: { remove: false } } }],
    ['missing edges', undefined],
  ])('rejects invalid values: %s', (_label, value) => {
    const input =
      value === undefined ? { components: {} } : { components: { api: value }, edges: EMPTY.edges };
    expect(ComponentOverridesDocSchema.safeParse(input).success).toBe(false);
  });
});

describe('applyOverrides: properties (seeded)', () => {
  const baseName = fc.constantFrom(...FIXTURE_NAMES);

  it('T-REPO-08: random override documents never throw and give a valid, sorted result with gap-free evidence ids', () => {
    assertProperty(
      fc.property(baseName, overridesDoc, (name, overrides) => {
        const r = applyOverrides(
          deepFreeze(structuredClone(results[name])),
          deepFreeze(structuredClone(overrides)),
        );
        expect(AnalysisResultSchema.safeParse(r).success).toBe(true);
        expect(structureProblems(r)).toEqual([]);
        for (const excluded of Object.entries(overrides.components).filter(([, o]) => o.exclude === true)) {
          expect(r.components.map((c) => c.name)).not.toContain(excluded[0]);
        }
      }),
    );
  });

  it('T-REPO-08: applyOverrides never mutates its (deep-frozen) input', () => {
    assertProperty(
      fc.property(baseName, overridesDoc, (name, overrides) => {
        const input = deepFreeze(structuredClone(results[name]));
        const before = JSON.stringify(input);
        applyOverrides(input, deepFreeze(structuredClone(overrides)));
        expect(JSON.stringify(input)).toBe(before);
      }),
    );
  });

  it('T-REPO-08: applying the same overrides twice to the same input gives byte-identical JSON', () => {
    assertProperty(
      fc.property(baseName, overridesDoc, (name, overrides) => {
        const first = JSON.stringify(applyOverrides(results[name], overrides));
        const second = JSON.stringify(
          applyOverrides(structuredClone(results[name]), structuredClone(overrides)),
        );
        expect(second).toBe(first);
      }),
    );
  });

  it('T-REPO-07: the cycle finding is never duplicated and applying empty overrides again changes nothing', () => {
    assertProperty(
      fc.property(baseName, overridesDoc, (name, overrides) => {
        const r = applyOverrides(results[name], overrides);
        const cycles = r.findings.filter((f) => f.code === 'analysis.dependency_cycle');
        expect(cycles.length).toBeLessThanOrEqual(1);
        const again = applyOverrides(r, EMPTY);
        expect(JSON.stringify(again)).toBe(JSON.stringify(r));
      }),
    );
  });
});
