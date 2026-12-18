import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compile.js';
import { arbNormalizedSpec, assertRuns } from '../arbitraries.js';
import { goldenInput } from '../fixtures/contexts.js';
import { fixtureSpec } from '../stages/helpers.js';

const publicDb = (spec: ReturnType<typeof fixtureSpec>) => ({
  ...spec,
  components: spec.components.map((c) => (c.type === 'postgres' ? { ...c, expose: 'public' as const } : c)),
});

describe('INV-7: Postgres is never public; aws ports are unique', () => {
  it('generated aws specs compile with unique ports, and no postgres port is public (fixed seed, 200 runs)', () => {
    assertRuns(
      fc.property(arbNormalizedSpec('aws'), (spec) => {
        const result = compile(goldenInput(spec));
        if (!result.ok) return false;
        const ports = spec.components.map((c) => c.port);
        if (new Set(ports).size !== ports.length) return false;
        const publicPorts = result.document.selected.ir.moduleInstances.find((i) => i.instance === 'env')
          ?.inputs['public_ports'];
        const postgres = spec.components.filter((c) => c.type === 'postgres').map((c) => c.name);
        return postgres.every((name) => !Object.hasOwn(publicPorts ?? {}, name));
      }),
      200,
    );
  });

  it('generated specs never have a feasible plan with a public postgres (fixed seed, 200 runs)', () => {
    assertRuns(
      fc.property(
        fc.constantFrom('local' as const, 'sim' as const, 'aws' as const).chain((f) => arbNormalizedSpec(f)),
        (spec) => {
          const result = compile(goldenInput(publicDb(spec)));
          if (!result.ok) return false;
          const hasDb = spec.components.some((c) => c.type === 'postgres');
          return !hasDb || result.status === 'infeasible';
        },
      ),
      200,
    );
  });

  it('mutation: a public Postgres is infeasible with P-DB-NOT-PUBLIC on every target', () => {
    for (const fixture of ['notes-local.yaml', 'notes-sim.yaml', 'notes-aws.yaml']) {
      const result = compile(goldenInput(publicDb(fixtureSpec(fixture))));
      if (!result.ok) throw new Error(`${fixture}: compile failed`);
      expect(result.status, fixture).toBe('infeasible');
      expect(result.planDigest).toBeNull();
      expect(result.document.selected.infeasibleReasons, fixture).toContain('P-DB-NOT-PUBLIC');
      const db = result.document.selected.ir.moduleInstances.find((i) => i.instance === 'db');
      if (db !== undefined) expect(db.inputs).not.toHaveProperty('publish', true);
    }
  });

  it('mutation: duplicate aws ports give compile.port_conflict at the capability stage', () => {
    const spec = fixtureSpec('notes-aws.yaml');
    const clash = {
      ...spec,
      components: spec.components.map((c) => (c.type === 'container-service' ? { ...c, port: 9000 } : c)),
    };
    const result = compile(goldenInput(clash));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe('capability');
    expect(result.issues.map((i) => i.code)).toContain('compile.port_conflict');
  });

  it('the same duplicate ports are fine on a local target', () => {
    const spec = fixtureSpec('notes-local.yaml');
    const clash = {
      ...spec,
      components: spec.components.map((c) => (c.type === 'container-service' ? { ...c, port: 9000 } : c)),
    };
    expect(compile(goldenInput(clash)).ok).toBe(true);
  });
});
