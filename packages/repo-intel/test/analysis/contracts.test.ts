import { describe, expect, it } from 'vitest';
import {
  AnalysisResultSchema,
  FIELD_CONFIDENCE_KEYS,
  FindingSchema,
  type AnalysisComponent,
  type Finding,
} from '@cloudforge/contracts';
import type { Finding as SourceFinding } from '../../src/sources/types.js';
import { FIXTURE_NAMES, analyzeFixture, readFixtureInput } from './helpers/fixtures.js';

// Compile-time check: the two Finding types accept each other's values. `pnpm typecheck` fails if not.
const toContracts = (f: SourceFinding): Finding => f;
const toSource = (f: Finding): SourceFinding => f;

describe('Finding types', () => {
  it('are mutually assignable (compile-time) and round-trip through FindingSchema', () => {
    const source: SourceFinding = {
      code: 'source.entry_skipped',
      severity: 'warning',
      message: 'm',
      file: 'a',
    };
    const withMeta: Finding = {
      code: 'c',
      severity: 'info',
      message: 'm',
      meta: { cycle: ['a', 'b'], key: 'k' },
    };
    expect(FindingSchema.parse(toContracts(source))).toEqual(source);
    expect(FindingSchema.parse(toSource(withMeta))).toEqual(withMeta);
  });

  it('rejects unknown fields and bad meta values', () => {
    expect(FindingSchema.safeParse({ code: 'c', severity: 'info', message: 'm', extra: 1 }).success).toBe(
      false,
    );
    expect(
      FindingSchema.safeParse({ code: 'c', severity: 'info', message: 'm', meta: { a: 1 } }).success,
    ).toBe(false);
    expect(FindingSchema.safeParse({ code: 'c', severity: 'fatal', message: 'm' }).success).toBe(false);
  });

  it.each(FIXTURE_NAMES)('every source finding of %s passes FindingSchema.parse', async (name) => {
    for (const finding of (await readFixtureInput(name)).findings)
      expect(() => FindingSchema.parse(finding)).not.toThrow();
  });

  it('every finding in every analysis result passes FindingSchema.parse', async () => {
    for (const name of FIXTURE_NAMES) {
      for (const finding of (await analyzeFixture(name)).findings)
        expect(() => FindingSchema.parse(finding)).not.toThrow();
    }
  });
});

describe('AnalysisResultSchema', () => {
  it('uses only the documented fieldConfidence keys in every result', async () => {
    for (const name of FIXTURE_NAMES) {
      for (const c of (await analyzeFixture(name)).components) {
        for (const key of Object.keys(c.fieldConfidence))
          expect(FIELD_CONFIDENCE_KEYS as readonly string[]).toContain(key);
      }
    }
  });

  it('rejects an unknown fieldConfidence key and an inconsistent env entry', async () => {
    const result = await analyzeFixture('demo-notes');
    const component = result.components[0] as AnalysisComponent;
    const withKey = { ...result, components: [{ ...component, fieldConfidence: { bogus: 'high' } }] };
    expect(AnalysisResultSchema.safeParse(withKey).success).toBe(false);
    const badEnv = {
      ...result,
      components: [{ ...component, env: [{ name: 'X', kind: 'literal', value: null, reference: null }] }],
    };
    expect(AnalysisResultSchema.safeParse(badEnv).success).toBe(false);
  });
});
