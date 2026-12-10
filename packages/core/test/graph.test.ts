import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isAppError } from '../src/errors.js';
import { topoSortWithCycle } from '../src/graph.js';

function depsOf(record: Record<string, string[]>): Map<string, Set<string>> {
  return new Map(Object.entries(record).map(([name, list]) => [name, new Set(list)]));
}

describe('topoSortWithCycle', () => {
  it('orders dependencies first', () => {
    const result = topoSortWithCycle(['web', 'api', 'db'], depsOf({ db: [], api: ['db'], web: ['api'] }));
    expect(result).toEqual({ ok: true, order: ['db', 'api', 'web'] });
  });

  it('breaks ties lexicographically', () => {
    const result = topoSortWithCycle(['c', 'a', 'b', 'z'], depsOf({ z: ['a', 'b', 'c'] }));
    expect(result).toEqual({ ok: true, order: ['a', 'b', 'c', 'z'] });
  });

  it('treats names missing from the map as having no dependencies', () => {
    expect(topoSortWithCycle(['b', 'a'], new Map())).toEqual({ ok: true, order: ['a', 'b'] });
  });

  it('returns an empty order for no names', () => {
    expect(topoSortWithCycle([], new Map())).toEqual({ ok: true, order: [] });
  });

  it('reports the cycle a→b→c→a as [a,b,c,a]', () => {
    const result = topoSortWithCycle(['a', 'b', 'c'], depsOf({ a: ['b'], b: ['c'], c: ['a'] }));
    expect(result).toEqual({ ok: false, cycle: ['a', 'b', 'c', 'a'] });
  });

  it('rotates the cycle so its smallest name comes first', () => {
    const result = topoSortWithCycle(['b', 'c', 'd'], depsOf({ b: ['d'], d: ['c'], c: ['d'] }));
    expect(result).toEqual({ ok: false, cycle: ['c', 'd', 'c'] });
  });

  it('ignores acyclic nodes that lead into a cycle', () => {
    const result = topoSortWithCycle(['a', 'c', 'd'], depsOf({ a: ['c'], c: ['d'], d: ['c'] }));
    expect(result).toEqual({ ok: false, cycle: ['c', 'd', 'c'] });
  });

  it('reports a self-dependency as a one-node cycle', () => {
    expect(topoSortWithCycle(['a'], depsOf({ a: ['a'] }))).toEqual({ ok: false, cycle: ['a', 'a'] });
  });

  it('throws INTERNAL for an edge to an unknown name', () => {
    let caught: unknown;
    try {
      topoSortWithCycle(['a'], depsOf({ a: ['ghost'] }));
    } catch (e) {
      caught = e;
    }
    expect(isAppError(caught)).toBe(true);
    expect(isAppError(caught) && caught.code).toBe('INTERNAL');
  });

  it('respects every edge on random DAGs and is deterministic (property)', () => {
    const dag = fc.integer({ min: 1, max: 9 }).chain((n) =>
      fc.tuple(
        fc.constant(n),
        fc.shuffledSubarray(
          Array.from({ length: n }, (_, i) => i),
          { minLength: n, maxLength: n },
        ),
        fc.array(fc.array(fc.boolean(), { minLength: n, maxLength: n }), { minLength: n, maxLength: n }),
      ),
    );
    fc.assert(
      fc.property(dag, ([n, rank, matrix]) => {
        const names = Array.from({ length: n }, (_, i) => `n${String(i)}`);
        const deps = new Map<string, Set<string>>();
        for (let i = 0; i < n; i++) {
          const targets = new Set<string>();
          for (let j = 0; j < n; j++) {
            // an edge i -> j is allowed only when j has a lower rank, which keeps the graph acyclic
            if (matrix[i]?.[j] === true && (rank[j] ?? 0) < (rank[i] ?? 0)) targets.add(`n${String(j)}`);
          }
          deps.set(`n${String(i)}`, targets);
        }
        const result = topoSortWithCycle(names, deps);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect([...result.order].sort()).toEqual([...names].sort());
        for (const [from, targets] of deps) {
          for (const to of targets) {
            expect(result.order.indexOf(to)).toBeLessThan(result.order.indexOf(from));
          }
        }
        expect(topoSortWithCycle([...names].reverse(), deps)).toEqual(result);
      }),
    );
  });
});
