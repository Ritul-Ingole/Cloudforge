import { describe, expect, it } from 'vitest';
import { TARGET_KINDS } from '@cloudforge/contracts';
import type { NormalizedSpec } from '@cloudforge/spec';
import { MODULE_CATALOG } from '../../src/index.js';
import { capabilityStage, supportsComponentType } from '../../src/stages/capability.js';
import type { CompileInput } from '../../src/types.js';
import { component, fixtureSpec, secret, specOf, targetOf } from './helpers.js';

type Input = Pick<CompileInput, 'spec' | 'target' | 'availableSecretNames' | 'catalog'>;
const check = (spec: NormalizedSpec, over: Partial<Input> = {}) =>
  capabilityStage({
    spec,
    target: targetOf('local_docker'),
    availableSecretNames: [],
    catalog: MODULE_CATALOG,
    ...over,
  });

const without = (id: string) => ({
  ...MODULE_CATALOG,
  modules: MODULE_CATALOG.modules.filter((m) => m.id !== id),
});

describe('supportsComponentType', () => {
  it.each(TARGET_KINDS)(
    'T-CMP-05: %s supports container-service and postgres in the real catalog',
    (kind) => {
      expect(supportsComponentType(MODULE_CATALOG, kind, 'container-service')).toBe(true);
      expect(supportsComponentType(MODULE_CATALOG, kind, 'postgres')).toBe(true);
    },
  );

  it('T-CMP-05: a catalog without ld-postgres does not support postgres on local_docker, but still container-service', () => {
    const catalog = without('ld-postgres');
    expect(supportsComponentType(catalog, 'local_docker', 'postgres')).toBe(false);
    expect(supportsComponentType(catalog, 'local_docker', 'container-service')).toBe(true);
    expect(supportsComponentType(catalog, 'simulated', 'postgres')).toBe(true);
  });

  it('T-CMP-05: aws needs the environment module with a containers input (aws-ecs-env-task)', () => {
    expect(supportsComponentType(without('aws-ecs-env-task'), 'aws', 'container-service')).toBe(false);
    expect(supportsComponentType(without('aws-env-base'), 'aws', 'postgres')).toBe(true);
  });
});

describe('capabilityStage: passing specs', () => {
  it('T-CMP-05: returns no issues for notes-local on local_docker and notes-sim on simulated', () => {
    expect(check(fixtureSpec('notes-local.yaml'))).toEqual([]);
    const sim = fixtureSpec('notes-sim.yaml');
    expect(check(sim, { target: targetOf('simulated', { name: sim.target }) })).toEqual([]);
  });

  it('T-CMP-05: returns no issues for notes-aws on an aws target with its region', () => {
    const spec = fixtureSpec('notes-aws.yaml');
    expect(spec.region).not.toBeNull();
    expect(check(spec, { target: targetOf('aws', { name: spec.target }) })).toEqual([]);
  });
});

describe('capabilityStage: target and region', () => {
  it('T-CMP-05: reports compile.target_mismatch at /spec/target', () => {
    const issues = check(specOf([component('a')], { target: 'other' }));
    expect(issues).toMatchObject([
      {
        code: 'compile.target_mismatch',
        severity: 'error',
        path: '/spec/target',
        meta: { expected: 'local', actual: 'other' },
      },
    ]);
  });

  it('T-CMP-05: reports compile.target_disabled without a path', () => {
    const issues = check(specOf([component('a')]), { target: targetOf('local_docker', { enabled: false }) });
    expect(issues).toMatchObject([{ code: 'compile.target_disabled', meta: { target: 'local' } }]);
    expect(issues[0]?.path).toBeUndefined();
  });

  it('T-CMP-05: reports compile.region_required for aws without a region', () => {
    const issues = check(specOf([component('a')]), { target: targetOf('aws') });
    expect(issues).toMatchObject([{ code: 'compile.region_required', path: '/spec/region' }]);
  });

  it.each(['local_docker', 'simulated'] as const)(
    'T-CMP-05: reports compile.region_not_applicable for a region on %s',
    (kind) => {
      const issues = check(specOf([component('a')], { region: 'ap-south-1' }), { target: targetOf(kind) });
      expect(issues).toMatchObject([
        { code: 'compile.region_not_applicable', path: '/spec/region', meta: { targetKind: kind } },
      ]);
    },
  );

  it('T-CMP-05: accepts a region on aws', () => {
    expect(check(specOf([component('a')], { region: 'ap-south-1' }), { target: targetOf('aws') })).toEqual(
      [],
    );
  });
});

describe('capabilityStage: components', () => {
  it('T-CMP-05: reports compile.unsupported_component_type at /spec/components/<i>/type (name-sorted index)', () => {
    const issues = check(specOf([component('web'), component('db', { type: 'postgres' })]), {
      catalog: without('ld-postgres'),
    });
    expect(issues).toMatchObject([
      {
        code: 'compile.unsupported_component_type',
        severity: 'error',
        path: '/spec/components/0/type',
        meta: { component: 'db', type: 'postgres', targetKind: 'local_docker' },
      },
    ]);
  });

  it('T-CMP-05: reports compile.secret_not_found with the env path, and accepts known secrets', () => {
    const spec = specOf([component('api', { env: [secret('TOKEN', 'missing'), secret('KEY', 'known')] })]);
    const issues = check(spec, { availableSecretNames: ['known'] });
    expect(issues).toMatchObject([
      {
        code: 'compile.secret_not_found',
        path: '/spec/components/0/env/TOKEN',
        meta: { component: 'api', secret: 'missing' },
      },
    ]);
    expect(check(spec, { availableSecretNames: ['known', 'missing'] })).toEqual([]);
  });

  it('T-CMP-05: allows 6 components and reports compile.too_many_components for 7', () => {
    const many = (n: number) =>
      specOf(Array.from({ length: n }, (_, i) => component(`c${String(i)}`, { port: 8000 + i })));
    expect(check(many(6))).toEqual([]);
    expect(check(many(7))).toMatchObject([
      { code: 'compile.too_many_components', path: '/spec/components', meta: { count: 7, limit: 6 } },
    ]);
  });
});

describe('capabilityStage: aws port conflicts', () => {
  const aws = (spec: NormalizedSpec) => check({ ...spec, region: 'ap-south-1' }, { target: targetOf('aws') });

  it('T-CMP-05: reports every component sharing a port with meta.port and meta.with', () => {
    const issues = aws(specOf([component('b'), component('a'), component('c', { port: 9000 })]));
    expect(issues).toMatchObject([
      {
        code: 'compile.port_conflict',
        path: '/spec/components/0/port',
        meta: { component: 'a', port: 8080, with: ['b'] },
      },
      {
        code: 'compile.port_conflict',
        path: '/spec/components/1/port',
        meta: { component: 'b', port: 8080, with: ['a'] },
      },
    ]);
  });

  it('T-CMP-05: reports a container on 5432 next to a postgres component (postgres counts as 5432)', () => {
    const issues = aws(specOf([component('api', { port: 5432 }), component('db', { type: 'postgres' })]));
    expect(issues.map((i) => [i.path, (i.meta as { component: string }).component])).toEqual([
      ['/spec/components/0/port', 'api'],
      ['/spec/components/1/port', 'db'],
    ]);
  });

  it('T-CMP-05: lists all other components for a port shared by three', () => {
    const issues = aws(specOf([component('a'), component('b'), component('c')]));
    expect(issues).toHaveLength(3);
    expect(issues[2]?.meta).toMatchObject({ component: 'c', with: ['a', 'b'] });
  });

  it.each(['local_docker', 'simulated'] as const)('T-CMP-05: does not check ports on %s', (kind) => {
    expect(check(specOf([component('a'), component('b')]), { target: targetOf(kind) })).toEqual([]);
  });
});

describe('capabilityStage: several issues at once', () => {
  it('T-CMP-05: collects every issue in one pass, sorted by path then code, all with severity error', () => {
    const comps = [
      component('b', { port: 8080, env: [secret('TOKEN', 'missing')] }),
      component('a', { port: 8080 }),
      component('db', { type: 'postgres' }),
      ...['c', 'd', 'e', 'f'].map((n, i) => component(n, { port: 7000 + i })),
    ];
    const issues = check(specOf(comps, { target: 'elsewhere' }), {
      target: targetOf('aws', { enabled: false, name: 'aws-sandbox' }),
      catalog: without('aws-ecs-env-task'),
    });
    expect(issues.map((i) => [i.path ?? null, i.code])).toEqual([
      [null, 'compile.target_disabled'],
      ['/spec/components', 'compile.too_many_components'],
      ['/spec/components/0/port', 'compile.port_conflict'],
      ['/spec/components/0/type', 'compile.unsupported_component_type'],
      ['/spec/components/1/env/TOKEN', 'compile.secret_not_found'],
      ['/spec/components/1/port', 'compile.port_conflict'],
      ['/spec/components/1/type', 'compile.unsupported_component_type'],
      ['/spec/components/2/type', 'compile.unsupported_component_type'],
      ['/spec/components/3/type', 'compile.unsupported_component_type'],
      ['/spec/components/4/type', 'compile.unsupported_component_type'],
      ['/spec/components/5/type', 'compile.unsupported_component_type'],
      ['/spec/components/6/type', 'compile.unsupported_component_type'],
      ['/spec/region', 'compile.region_required'],
      ['/spec/target', 'compile.target_mismatch'],
    ]);
    expect(issues.every((i) => i.severity === 'error')).toBe(true);
  });
});
