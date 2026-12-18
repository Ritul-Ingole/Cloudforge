import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compile.js';
import { arbFlavor, arbNormalizedSpec, assertRuns } from '../arbitraries.js';
import { goldenInput } from '../fixtures/contexts.js';

describe('INV-4: resource addresses', () => {
  it('addresses are unique, sorted and at most 40 in every built candidate (fixed seed, 200 runs)', () => {
    let built = 0;
    assertRuns(
      fc.property(
        arbFlavor.chain((f) => arbNormalizedSpec(f)),
        (spec) => {
          const result = compile(goldenInput(spec));
          if (!result.ok) return false;
          const candidates = [result.document.selected, ...result.document.alternatives];
          return candidates.every((c) => {
            const addresses = c.ir.resources.map((r) => r.address);
            if (addresses.length > 0) built++;
            return (
              new Set(addresses).size === addresses.length &&
              addresses.length <= 40 &&
              addresses.join('\n') === [...addresses].sort().join('\n')
            );
          });
        },
      ),
      200,
    );
    expect(built).toBeGreaterThan(100);
  });
});
