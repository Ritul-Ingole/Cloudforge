import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseSpecYaml } from '@cloudforge/spec';
import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compile.js';
import { goldenInput } from '../fixtures/contexts.js';
import { component, fixtureSpec } from '../stages/helpers.js';

const fixturesDir = path.resolve(import.meta.dirname, '../../../../fixtures/specs');

describe('INV-8: invalid specs never produce ok: true', () => {
  it('cycle.yaml is rejected by compile at the resolve stage', () => {
    const result = compile(goldenInput(fixtureSpec('cycle.yaml')));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe('resolve');
      expect(result.issues.map((i) => i.code)).toEqual(['compile.dependency_cycle']);
      expect(result.issues[0]?.meta).toEqual({ cycle: 'a,b,c,a' });
    }
  });

  it('invalid-unknown-field.yaml never reaches compile: the parser rejects it', () => {
    const parsed = parseSpecYaml(readFileSync(path.join(fixturesDir, 'invalid-unknown-field.yaml'), 'utf8'));
    expect(parsed.ok).toBe(false);
  });

  const mutations: [
    string,
    (spec: ReturnType<typeof fixtureSpec>) => ReturnType<typeof fixtureSpec>,
    string,
    'resolve' | 'capability',
  ][] = [
    ['a target mismatch', (s) => ({ ...s, target: 'other' }), 'compile.target_mismatch', 'capability'],
    [
      'a secretRef that is not available',
      (s) => ({
        ...s,
        components: s.components.map((c, i) =>
          i === 0 && c.type === 'container-service'
            ? {
                ...c,
                env: [
                  ...c.env,
                  { name: 'CRED', source: { kind: 'secretRef' as const, secret: 'missing-secret' } },
                ],
              }
            : c,
        ),
      }),
      'compile.secret_not_found',
      'capability',
    ],
    [
      'seven components',
      (s) => ({
        ...s,
        components: Array.from({ length: 7 }, (_, i) => component(`c${String(i)}`, { port: 8000 + i })),
      }),
      'compile.too_many_components',
      'capability',
    ],
    [
      'an unknown dependsOn target',
      (s) => ({
        ...s,
        components: s.components.map((c, i) => (i === 0 ? { ...c, dependsOn: ['ghost'] } : c)),
      }),
      'compile.unresolved_reference',
      'resolve',
    ],
    [
      'a self dependency',
      (s) => ({
        ...s,
        components: s.components.map((c, i) => (i === 0 ? { ...c, dependsOn: [c.name] } : c)),
      }),
      'compile.self_dependency',
      'resolve',
    ],
  ];

  it.each(mutations)('%s is rejected with a code and no digest', (_name, mutate, code, stage) => {
    // The target name of the mutated spec must stay known to the golden contexts except for the mismatch case.
    const base = fixtureSpec('notes-local.yaml');
    const mutated = mutate(base);
    const input = goldenInput(mutated.target === 'other' ? base : mutated);
    const result = compile(mutated.target === 'other' ? { ...input, spec: mutated } : input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe(stage);
    expect(result.issues.map((i) => i.code)).toContain(code);
    expect(result.document.status).toBe('rejected');
    expect(Object.hasOwn(result, 'planDigest')).toBe(false);
  });
});
