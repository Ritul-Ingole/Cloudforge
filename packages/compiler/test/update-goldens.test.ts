import { describe, expect, it } from 'vitest';
import { compile } from '../src/compile.js';
import { GOLDEN_CASES, goldenCaseInput } from './fixtures/contexts.js';
import { decideUpdate } from '../scripts/update-goldens.js';
import type { GoldenFile } from '../scripts/update-goldens.js';

function golden(name: string): GoldenFile {
  const c = GOLDEN_CASES.find((g) => g.name === name);
  if (c === undefined) throw new Error('no case');
  const result = compile(goldenCaseInput(c));
  if (!result.ok) throw new Error('compile failed');
  return { planDigest: result.planDigest, document: result.document };
}
const local = golden('notes-local');
const sim = golden('notes-sim');
/** The same golden after a code change that altered the output without a version change. */
const changed = (g: GoldenFile): GoldenFile => ({
  planDigest: g.planDigest,
  document: { ...g.document, order: [...g.document.order].reverse() },
});
const withVersion = (
  g: GoldenFile,
  field: 'compilerVersion' | 'catalogVersion' | 'policyVersion' | 'pricingVersion',
): GoldenFile => ({
  planDigest: g.planDigest,
  document: { ...g.document, [field]: 'other' },
});

describe('decideUpdate (the golden update script refuses silent updates)', () => {
  it('creates missing goldens', () => {
    expect(decideUpdate({ a: null }, { a: local }, false)).toEqual({
      ok: true,
      create: ['a'],
      rewrite: [],
      unchanged: [],
    });
  });

  it('leaves equal goldens alone, even with --accept', () => {
    expect(decideUpdate({ a: local }, { a: local }, false)).toEqual({
      ok: true,
      create: [],
      rewrite: [],
      unchanged: ['a'],
    });
    expect(decideUpdate({ a: local }, { a: local }, true)).toMatchObject({
      ok: true,
      unchanged: ['a'],
      rewrite: [],
    });
  });

  it('refuses when the versions are equal and the output differs (regression)', () => {
    expect(decideUpdate({ a: changed(local) }, { a: local }, false)).toEqual({
      ok: false,
      regressions: ['a'],
    });
  });

  it('rewrites a differing golden with --accept', () => {
    expect(decideUpdate({ a: changed(local) }, { a: local }, true)).toEqual({
      ok: true,
      create: [],
      rewrite: ['a'],
      unchanged: [],
    });
  });

  it.each(['compilerVersion', 'catalogVersion', 'policyVersion', 'pricingVersion'] as const)(
    'rewrites when the stored %s differs from the current one',
    (field) => {
      const decision = decideUpdate({ a: withVersion(local, field) }, { a: local }, false);
      expect(decision).toEqual({ ok: true, create: [], rewrite: ['a'], unchanged: [] });
    },
  );

  it('writes nothing at all when any golden is a regression (even if others are new or changed by version)', () => {
    const decision = decideUpdate(
      { a: changed(local), b: null, c: withVersion(sim, 'catalogVersion') },
      { a: local, b: sim, c: sim },
      false,
    );
    expect(decision).toEqual({ ok: false, regressions: ['a'] });
  });

  it('handles several goldens at once, sorted by name', () => {
    const decision = decideUpdate(
      { z: null, a: local, m: withVersion(sim, 'pricingVersion') },
      { z: sim, a: local, m: sim },
      false,
    );
    expect(decision).toEqual({ ok: true, create: ['z'], rewrite: ['m'], unchanged: ['a'] });
  });
});
