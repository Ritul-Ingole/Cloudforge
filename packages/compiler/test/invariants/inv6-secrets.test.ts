import { canonicalJson } from '@cloudforge/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compile.js';
import type { PlanDocument } from '../../src/document.js';
import { LITERAL_WORDS, arbEnvSpec, arbFlavor, arbNormalizedSpec, assertRuns } from '../arbitraries.js';
import { goldenInput } from '../fixtures/contexts.js';
import { fixtureSpec } from '../stages/helpers.js';

const CREDENTIALED_URL = /:\/\/[^\s"/:@]+:[^\s"/@]+@/;
const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)/;

/** The values found in the whole document (selected and alternatives): planted secrets and credentialed URLs. */
function leaks(document: PlanDocument, secretValues: readonly string[]): string[] {
  const text = canonicalJson(document);
  const found = secretValues.filter((v) => text.includes(v));
  const url = CREDENTIALED_URL.exec(text);
  return url === null ? found : [...found, url[0]];
}

/** Fake secret values: unique, at least 16 characters, and not shaped like anything the compiler writes. */
const arbSecretValues = fc
  .uniqueArray(fc.stringMatching(/^[A-Za-z0-9]{16,32}$/), { minLength: 2, maxLength: 4 })
  .map((values) => values.map((v) => `fakeSecret${v}`));

describe('INV-6: no secret value in the document', () => {
  it('the generators never produce URL-like or secret-shaped literals', () => {
    assertRuns(
      fc.property(
        arbFlavor.chain((f) => arbEnvSpec(f)),
        (spec) =>
          spec.spec.components.every((c) => {
            if (c.type !== 'container-service') return true;
            return Object.entries(c.env ?? {}).every(([name, source]) => {
              if (SECRET_NAME.test(name)) return false;
              if (!('value' in source)) return true;
              return (
                (LITERAL_WORDS as readonly string[]).includes(source.value) && !/[:/@]/.test(source.value)
              );
            });
          }),
      ),
      200,
    );
  });

  it('T-CMP-06: INV-6 fake secret values given to the compile context never appear in the whole document (fixed seed, 200 runs)', () => {
    let withSecrets = 0;
    assertRuns(
      fc.property(
        arbFlavor.chain((f) => fc.tuple(arbNormalizedSpec(f), arbSecretValues)),
        ([spec, values]) => {
          // CompileInput has no secret map; extra properties are the "unused map" of the task text.
          const input = {
            ...goldenInput(spec),
            secretValues: Object.fromEntries(
              values.map((v, i) => [i === 0 ? 'demo-api-token' : `other-${String(i)}`, v]),
            ),
            secrets: values,
          };
          const result = compile(input);
          if (!result.ok) return false;
          if (JSON.stringify(spec).includes('secretRef')) withSecrets++;
          return leaks(result.document, values).length === 0;
        },
      ),
      200,
    );
    expect(withSecrets).toBeGreaterThan(20);
  });

  it('every secretRef becomes a key reference (org:<name>), never a value', () => {
    const spec = {
      ...fixtureSpec('notes-local.yaml'),
    };
    const withSecret = {
      ...spec,
      components: spec.components.map((c) =>
        c.name === 'web'
          ? {
              ...c,
              env: [
                ...c.env,
                { name: 'CRED', source: { kind: 'secretRef' as const, secret: 'demo-api-token' } },
              ],
            }
          : c,
      ),
    };
    const result = compile(goldenInput(withSecret));
    if (!result.ok) throw new Error('compile failed');
    const text = canonicalJson(result.document);
    expect(text).toContain('org:demo-api-token');
    expect(result.document.selected.ir.secretsToMaterialize.map((s) => s.secretKey)).toContain(
      'org:demo-api-token',
    );
  });

  it('positive control: the scan finds a planted value and a planted credentialed URL, in selected and in alternatives', () => {
    const result = compile(goldenInput(fixtureSpec('notes-local.yaml')));
    if (!result.ok) throw new Error('compile failed');
    const values = ['fakeSecretAbCdEf0123456789'];
    expect(leaks(result.document, values)).toEqual([]);

    const inSelected = structuredClone(result.document);
    (inSelected.selected.ir.moduleInstances[0]?.inputs as Record<string, unknown>)['leak'] = values[0];
    expect(leaks(inSelected, values)).toEqual(values);

    const inAlternative = structuredClone(result.document);
    const alternative = inAlternative.alternatives[0];
    if (alternative === undefined) throw new Error('no alternative');
    (alternative.ir.moduleInstances[0]?.inputs as Record<string, unknown>)['leak'] = values[0];
    expect(leaks(inAlternative, values)).toEqual(values);

    const withUrl = structuredClone(result.document);
    (withUrl.selected.ir.moduleInstances[0]?.inputs as Record<string, unknown>)['url'] =
      'postgresql://app:pw123456@db:5432/app';
    expect(leaks(withUrl, values)).toEqual(['://app:pw123456@']);
  });
});
