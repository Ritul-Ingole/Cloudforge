import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compile.js';
import { arbFlavor, arbNormalizedSpec, assertRuns } from '../arbitraries.js';
import { goldenInput } from '../fixtures/contexts.js';

describe('INV-3: edges and order', () => {
  it('every edge endpoint is a component and every dependency precedes its dependent (fixed seed, 200 runs)', () => {
    assertRuns(
      fc.property(
        arbFlavor.chain((f) => arbNormalizedSpec(f)),
        (spec) => {
          const result = compile(goldenInput(spec));
          if (!result.ok) return false;
          const { graph, order } = result.document;
          const names = spec.components.map((c) => c.name);
          const position = new Map(order.map((n, i) => [n, i]));
          const endpointsOk = graph.edges.every((e) => names.includes(e.from) && names.includes(e.to));
          const edgesOrdered = graph.edges.every(
            (e) => (position.get(e.to) ?? Infinity) < (position.get(e.from) ?? -1),
          );
          const dependsOnOrdered = spec.components.every((c) =>
            c.dependsOn.every((d) => (position.get(d) ?? Infinity) < (position.get(c.name) ?? -1)),
          );
          const orderIsAPermutation = [...order].sort().join() === [...names].sort().join();
          return endpointsOk && edgesOrdered && dependsOnOrdered && orderIsAPermutation;
        },
      ),
      200,
    );
  });

  it('the generated graphs have edges (the property is not vacuous)', () => {
    let withEdges = 0;
    assertRuns(
      fc.property(
        arbFlavor.chain((f) => arbNormalizedSpec(f)),
        (spec) => {
          const result = compile(goldenInput(spec));
          if (result.ok && result.document.graph.edges.length > 0) withEdges++;
          return true;
        },
      ),
      200,
    );
    expect(withEdges).toBeGreaterThan(20);
  });
});
