import { canonicalJson } from '@cloudforge/core';
import { EnvironmentSpecV1Schema, normalizeSpec, parseSpecYaml, specToYaml } from '@cloudforge/spec';
import type { EnvironmentSpecV1 } from '@cloudforge/spec';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compile.js';
import { arbEnvSpec, arbFlavor, assertRuns } from '../arbitraries.js';
import { goldenInput, specDigestOf } from '../fixtures/contexts.js';

/** Reorders `items` by sorting on the given random keys. */
const permute = <T>(items: readonly T[], keys: readonly number[]): T[] =>
  items
    .map((item, i) => ({ item, key: keys[i % Math.max(keys.length, 1)] ?? 0, i }))
    .sort((a, b) => a.key - b.key || a.i - b.i)
    .map((x) => x.item);

/** Permutes component order, env-key order and dependsOn order of a parsed spec. */
function permuteSpec(spec: EnvironmentSpecV1, keys: readonly number[]): EnvironmentSpecV1 {
  const components = permute(spec.spec.components, keys).map((c) => {
    if (c.type !== 'container-service') return c;
    return {
      ...c,
      ...(c.env === undefined ? {} : { env: Object.fromEntries(permute(Object.entries(c.env), keys)) }),
      ...(c.dependsOn === undefined ? {} : { dependsOn: permute(c.dependsOn, keys) }),
    };
  });
  return { ...spec, spec: { ...spec.spec, components } };
}

/** The real path: parsed spec, YAML text, parser, normalizer. */
function throughYaml(spec: EnvironmentSpecV1) {
  const parsed = parseSpecYaml(specToYaml(spec));
  if (!parsed.ok) throw new Error(`generated spec did not parse: ${JSON.stringify(parsed.issues)}`);
  return normalizeSpec(parsed.spec);
}

describe('INV-2: permuting the YAML does not change specDigest or planDigest', () => {
  it('the generators produce schema-valid specs', () => {
    assertRuns(
      fc.property(
        arbFlavor.chain((f) => arbEnvSpec(f)),
        (s) => EnvironmentSpecV1Schema.safeParse(s).success,
      ),
      200,
    );
  });

  it('T-CMP-02: INV-2 permuted component, env-key and dependsOn order keep the digests (fixed seed, 200 runs)', () => {
    assertRuns(
      fc.property(
        arbFlavor.chain((flavor) =>
          fc.tuple(arbEnvSpec(flavor), fc.array(fc.nat(), { minLength: 1, maxLength: 12 })),
        ),
        ([spec, keys]) => {
          const original = throughYaml(spec);
          const permuted = throughYaml(permuteSpec(spec, keys));
          if (specDigestOf(original) !== specDigestOf(permuted)) return false;
          const a = compile(goldenInput(original));
          const b = compile(goldenInput(permuted));
          if (canonicalJson(a.document) !== canonicalJson(b.document)) return false;
          return a.ok === b.ok && (!a.ok || !b.ok || a.planDigest === b.planDigest);
        },
      ),
      200,
    );
  }, 120_000);

  it('T-CMP-02: the permutation really reorders (a reversed spec differs before normalization)', () => {
    const spec = EnvironmentSpecV1Schema.parse({
      apiVersion: 'cloudforge.dev/v1',
      kind: 'EnvironmentSpec',
      metadata: { name: 'ab' },
      spec: {
        target: 'local',
        components: [
          { name: 'a', type: 'container-service', build: { context: 'a' }, port: 3000 },
          { name: 'b', type: 'container-service', build: { context: 'b' }, port: 3001 },
        ],
      },
    });
    const swapped = permuteSpec(spec, [1, 0]);
    expect(swapped.spec.components.map((c) => c.name)).toEqual(['b', 'a']);
    expect(specDigestOf(throughYaml(spec))).toBe(specDigestOf(throughYaml(swapped)));
  });
});
