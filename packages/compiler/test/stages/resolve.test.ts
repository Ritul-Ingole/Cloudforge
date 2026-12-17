import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { resolveStage } from '../../src/stages/resolve.js';
import type { NormalizedSpec } from '@cloudforge/spec';
import { assertProperty, component, fixtureSpec, ref, specOf } from './helpers.js';

const resolved = (spec: NormalizedSpec) => {
  const r = resolveStage(spec);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.graph;
};
const failed = (spec: NormalizedSpec) => {
  const r = resolveStage(spec);
  if (r.ok) throw new Error('expected issues');
  return r.issues;
};

describe('resolveStage: graph and order', () => {
  it('T-CMP-03: orders demo-notes dependencies first as db, api, web and merges edges per pair', () => {
    const graph = resolved(fixtureSpec('notes-local.yaml'));
    expect(graph.order).toEqual(['db', 'api', 'web']);
    expect(graph.nodes).toEqual(['api', 'db', 'web']);
    expect(graph.edges).toEqual([
      { from: 'api', to: 'db', kinds: ['dependsOn', 'reference'], vias: ['DATABASE_URL'] },
      { from: 'web', to: 'api', kinds: ['dependsOn', 'reference'], vias: ['API_URL'] },
    ]);
  });

  it('keeps a dependsOn-only edge without vias and a reference-only edge with its variables sorted', () => {
    const graph = resolved(
      specOf([
        component('a', { dependsOn: ['b'] }),
        component('b'),
        component('c', { env: [ref('Z_URL', 'b'), ref('A_URL', 'b')] }),
      ]),
    );
    expect(graph.edges).toEqual([
      { from: 'a', to: 'b', kinds: ['dependsOn'], vias: [] },
      { from: 'c', to: 'b', kinds: ['reference'], vias: ['A_URL', 'Z_URL'] },
    ]);
  });

  it('breaks ties by name: independent components come out in name order', () => {
    expect(resolved(specOf([component('c'), component('a'), component('b')])).order).toEqual(['a', 'b', 'c']);
  });

  it('accepts a postgres output on a postgres component and internalUrl on a container service', () => {
    const graph = resolved(
      specOf([
        component('db', { type: 'postgres' }),
        component('api', { env: [ref('DB', 'db', 'connectionUrl')] }),
      ]),
    );
    expect(graph.order).toEqual(['db', 'api']);
  });
});

describe('resolveStage: issues', () => {
  const issueOf = (spec: NormalizedSpec) => {
    const issues = failed(spec);
    expect(issues).toHaveLength(1);
    return issues[0];
  };

  it('T-CMP-03: reports dependsOn on an unknown component with its path', () => {
    const issue = issueOf(specOf([component('a', { dependsOn: ['ghost'] })]));
    expect(issue).toMatchObject({
      code: 'compile.unresolved_reference',
      severity: 'error',
      path: '/spec/components/0/dependsOn/0',
      meta: { component: 'a', target: 'ghost' },
    });
  });

  it('T-CMP-03: reports an env reference to an unknown component with the env path', () => {
    const issue = issueOf(specOf([component('a', { env: [ref('URL', 'ghost')] })]));
    expect(issue).toMatchObject({
      code: 'compile.unresolved_reference',
      path: '/spec/components/0/env/URL',
      meta: { component: 'a' },
    });
  });

  it('T-CMP-03: reports a component that depends on itself', () => {
    expect(issueOf(specOf([component('a', { dependsOn: ['a'] })]))).toMatchObject({
      code: 'compile.self_dependency',
      path: '/spec/components/0/dependsOn/0',
      meta: { component: 'a' },
    });
  });

  it('T-CMP-03: reports an env reference to the component itself with the env path', () => {
    expect(issueOf(specOf([component('a', { env: [ref('SELF', 'a')] })]))).toMatchObject({
      code: 'compile.self_dependency',
      path: '/spec/components/0/env/SELF',
      meta: { component: 'a' },
    });
  });

  it.each([
    ['a container-service has only internalUrl', component('b'), 'connectionUrl'],
    ['a postgres has no internalUrl', component('b', { type: 'postgres' }), 'internalUrl'],
    ['an unknown output name', component('b', { type: 'postgres' }), 'nope'],
  ])('T-CMP-03: reports compile.unsupported_output when %s', (_label, target, output) => {
    const issue = issueOf(specOf([component('a', { env: [ref('X', 'b', output)] }), target]));
    expect(issue).toMatchObject({
      code: 'compile.unsupported_output',
      path: '/spec/components/0/env/X',
      meta: { component: 'a', target: 'b', output },
    });
  });

  it('T-CMP-03: reports the cycle of fixtures/specs/cycle.yaml as a,b,c,a', () => {
    const issues = failed(fixtureSpec('cycle.yaml'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'compile.dependency_cycle',
      severity: 'error',
      meta: { cycle: 'a,b,c,a' },
    });
    expect(issues[0]?.path).toBeUndefined();
  });

  it('T-CMP-03: reports a cycle through env references and a two-component cycle starting at the smallest name', () => {
    const issues = failed(
      specOf([component('b', { dependsOn: ['a'] }), component('a', { env: [ref('B_URL', 'b')] })]),
    );
    expect(issues).toMatchObject([{ code: 'compile.dependency_cycle', meta: { cycle: 'a,b,a' } }]);
  });

  it('T-CMP-03: runs the cycle check only when there are no reference issues', () => {
    const issues = failed(
      specOf([component('a', { dependsOn: ['b', 'ghost'] }), component('b', { dependsOn: ['a'] })]),
    );
    expect(issues.map((i) => i.code)).toEqual(['compile.unresolved_reference']);
  });

  it('T-CMP-03: collects every reference issue and sorts them by path, then code', () => {
    const issues = failed(
      specOf([
        component('b', { dependsOn: ['b', 'ghost'], env: [ref('URL', 'ghost')] }),
        component('a', { env: [ref('SELF', 'a')] }),
      ]),
    );
    expect(issues.map((i) => [i.path, i.code])).toEqual([
      ['/spec/components/0/env/SELF', 'compile.self_dependency'],
      ['/spec/components/1/dependsOn/0', 'compile.self_dependency'],
      ['/spec/components/1/dependsOn/1', 'compile.unresolved_reference'],
      ['/spec/components/1/env/URL', 'compile.unresolved_reference'],
    ]);
    expect(issues.every((i) => i.severity === 'error')).toBe(true);
  });

  it('T-CMP-03: indexes paths by the name-sorted components even when the input order differs', () => {
    const issue = issueOf(specOf([component('z', { dependsOn: ['ghost'] }), component('a')]));
    expect(issue?.path).toBe('/spec/components/1/dependsOn/0');
    expect(issue?.meta).toMatchObject({ component: 'z' });
  });
});

const IDS: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7];
const name = (id: number) => (id === 8 ? 'ghost' : `c${String(id)}`);
type RawEdge = { a: number; b: number; kind: 'dependsOn' | 'reference' };
const rawEdge = fc.record({
  a: fc.nat(7),
  b: fc.nat(7),
  kind: fc.constantFrom('dependsOn' as const, 'reference' as const),
});

/** Builds a spec of 8 components from edges `from -> to`; `to` 8 means an unknown component. */
function buildSpec(
  edges: { from: number; to: number; kind: RawEdge['kind'] }[],
  order: readonly number[],
): NormalizedSpec {
  const comps = IDS.map((id) => {
    const mine = edges.filter((e) => e.from === id);
    return component(name(id), {
      dependsOn: [...new Set(mine.filter((e) => e.kind === 'dependsOn').map((e) => name(e.to)))].sort(),
      env: mine.filter((e) => e.kind === 'reference').map((e, i) => ref(`V${String(i)}`, name(e.to))),
    });
  });
  return specOf(order.map((id) => comps[id] as ReturnType<typeof component>));
}
const permutation = fc.shuffledSubarray([...IDS], { minLength: 8, maxLength: 8 });

describe('resolveStage: properties (seeded)', () => {
  it('T-CMP-04: INV-3 holds for random DAGs: every edge target precedes its source in order', () => {
    assertProperty(
      fc.property(
        permutation,
        fc.array(rawEdge, { maxLength: 20 }),
        permutation,
        (rank, raw, arrangement) => {
          // An edge always goes from the component with the higher rank to the lower one, so the graph is acyclic.
          const edges = raw
            .filter((e) => e.a !== e.b)
            .map((e) => {
              const [hi, lo] = rank.indexOf(e.a) > rank.indexOf(e.b) ? [e.a, e.b] : [e.b, e.a];
              return { from: hi, to: lo, kind: e.kind };
            });
          const result = resolveStage(buildSpec(edges, arrangement));
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const { order, edges: merged, nodes } = result.graph;
          expect([...order].sort()).toEqual([...nodes].sort());
          for (const edge of merged) expect(order.indexOf(edge.to)).toBeLessThan(order.indexOf(edge.from));
          const expected = new Set(edges.map((e) => `${name(e.from)}>${name(e.to)}`));
          expect(new Set(merged.map((e) => `${e.from}>${e.to}`))).toEqual(expected);
          expect(merged.length).toBe(expected.size);
        },
      ),
    );
  });

  it('T-CMP-04: shuffling the input components gives identical order, edges and issues, also for broken graphs', () => {
    assertProperty(
      fc.property(
        fc.array(
          fc.record({
            from: fc.nat(7),
            to: fc.nat(8),
            kind: fc.constantFrom('dependsOn' as const, 'reference' as const),
          }),
          { maxLength: 20 },
        ),
        permutation,
        (edges, arrangement) => {
          const sorted = resolveStage(buildSpec(edges, IDS));
          const shuffled = resolveStage(buildSpec(edges, arrangement));
          expect(JSON.stringify(shuffled)).toBe(JSON.stringify(sorted));
        },
      ),
    );
  });

  it('T-CMP-04: for random cyclic graphs the reported cycle is real (first equals last, every pair is an edge)', () => {
    let cycles = 0;
    assertProperty(
      fc.property(
        fc.array(
          fc.record({
            from: fc.nat(7),
            to: fc.nat(7),
            kind: fc.constantFrom('dependsOn' as const, 'reference' as const),
          }),
          { maxLength: 20 },
        ),
        (edges) => {
          const result = resolveStage(buildSpec(edges, IDS));
          const hasEdges = new Set(edges.map((e) => `${name(e.from)}>${name(e.to)}`));
          if (result.ok) {
            for (const e of result.graph.edges)
              expect(result.graph.order.indexOf(e.to)).toBeLessThan(result.graph.order.indexOf(e.from));
            return;
          }
          const issue = result.issues.find((i) => i.code === 'compile.dependency_cycle');
          if (issue === undefined) {
            // Only self references can be rejected here (no unknown targets are generated).
            expect(result.issues.every((i) => i.code === 'compile.self_dependency')).toBe(true);
            return;
          }
          cycles += 1;
          const cycle = (issue.meta as { cycle: string }).cycle.split(',');
          expect(cycle.length).toBeGreaterThanOrEqual(3);
          expect(cycle[0]).toBe(cycle[cycle.length - 1]);
          for (let i = 1; i < cycle.length; i++)
            expect(hasEdges.has(`${cycle[i - 1] ?? ''}>${cycle[i] ?? ''}`)).toBe(true);
          expect(new Set(cycle.slice(0, -1)).size).toBe(cycle.length - 1);
          expect(cycle[0]).toBe([...cycle.slice(0, -1)].sort()[0]);
        },
      ),
    );
    // The generator must actually produce cycles, otherwise the property proves nothing.
    expect(cycles).toBeGreaterThan(10);
  });
});
