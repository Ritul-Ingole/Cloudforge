import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AnalysisResultSchema, type AnalysisResult } from '@cloudforge/contracts';
import { FIXTURE_NAMES, analyzeFixture, expectedDir } from './helpers/fixtures.js';

type Expectation = {
  layout: string;
  status: string;
  components: Record<string, unknown>[];
  edges: Record<string, unknown>[];
  requiredFindings: { code: string; severity: string; meta?: Record<string, unknown> }[];
  forbiddenFindingSeverities?: string[];
  requiredSuggestions: string[];
  mustNotContainText: string[];
};

const expectations = JSON.parse(
  await readFile(path.join(expectedDir, 'expectations.json'), 'utf8'),
) as Record<string, Expectation>;

/** Maps the expectation vocabulary onto result fields. */
function componentMatches(
  actual: AnalysisResult['components'][number],
  want: Record<string, unknown>,
): boolean {
  for (const [key, value] of Object.entries(want)) {
    if (key === 'portConfidence') {
      if (actual.fieldConfidence.port !== value) return false;
    } else if (key === 'healthCheckConfidence') {
      if (actual.fieldConfidence.healthCheck !== value) return false;
    } else if (key === 'env') {
      for (const w of value as Record<string, unknown>[]) {
        const found = actual.env.find((e) => e.name === w['name']);
        if (!found) return false;
        for (const [k, v] of Object.entries(w)) {
          if ((found as Record<string, unknown>)[k] !== v) return false;
        }
      }
    } else if ((actual as Record<string, unknown>)[key] !== value) {
      return false;
    }
  }
  return true;
}

describe('analysis against fixtures/expected/expectations.json', () => {
  it('has an expectation for every fixture', () => {
    expect(Object.keys(expectations).sort()).toEqual([...FIXTURE_NAMES]);
  });

  describe.each(FIXTURE_NAMES)('%s', (name) => {
    const want = expectations[name] as Expectation;

    it('produces a schema-valid result with the expected layout, status and components', async () => {
      const result = AnalysisResultSchema.parse(await analyzeFixture(name));
      expect(result.layout).toBe(want.layout);
      expect(result.status).toBe(want.status);
      expect(result.components.map((c) => c.name)).toEqual(
        want.components.map((c) => c['name'] as string).sort(),
      );
      for (const w of want.components) {
        const actual = result.components.find((c) => c.name === w['name']);
        expect(actual, `component ${String(w['name'])}`).toBeDefined();
        expect(componentMatches(actual as AnalysisResult['components'][number], w), JSON.stringify(w)).toBe(
          true,
        );
      }
    });

    it('produces exactly the expected edges', async () => {
      const result = await analyzeFixture(name);
      expect(result.edges).toHaveLength(want.edges.length);
      for (const w of want.edges) {
        const found = result.edges.some((e) =>
          Object.entries(w).every(([k, v]) => (e as Record<string, unknown>)[k] === v),
        );
        expect(found, JSON.stringify(w)).toBe(true);
      }
    });

    it('reports the required findings and suggestions and no forbidden severity', async () => {
      const result = await analyzeFixture(name);
      for (const w of want.requiredFindings) {
        const found = result.findings.some(
          (f) =>
            f.code === w.code &&
            f.severity === w.severity &&
            Object.entries(w.meta ?? {}).every(([k, v]) => JSON.stringify(f.meta?.[k]) === JSON.stringify(v)),
        );
        expect(found, JSON.stringify(w)).toBe(true);
      }
      for (const code of want.requiredSuggestions) {
        expect(result.suggestions.map((s) => s.code)).toContain(code);
      }
      for (const severity of want.forbiddenFindingSeverities ?? []) {
        expect(result.findings.filter((f) => f.severity === severity)).toEqual([]);
      }
    });

    it('does not contain the forbidden text', async () => {
      const text = JSON.stringify(await analyzeFixture(name));
      for (const forbidden of want.mustNotContainText) expect(text).not.toContain(forbidden);
    });
  });
});
