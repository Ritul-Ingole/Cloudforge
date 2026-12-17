import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AnalysisResultSchema } from '@cloudforge/contracts';
import { resultDigest } from '../../src/index.js';
import { FIXTURE_NAMES, analyzeFixture, expectedDir } from './helpers/fixtures.js';

async function golden(name: string): Promise<unknown> {
  return JSON.parse(await readFile(path.join(expectedDir, `${name}.analysis.json`), 'utf8')) as unknown;
}

describe('golden analysis files', () => {
  it.each(FIXTURE_NAMES)('T-REPO-01: analysis of %s equals its committed golden', async (name) => {
    const result = await analyzeFixture(name);
    const committed = await golden(name);
    expect(result).toEqual(committed);
    expect(resultDigest(AnalysisResultSchema.parse(committed))).toBe(resultDigest(result));
  });

  it('T-REPO-01: golden files are pretty JSON with a trailing newline', async () => {
    for (const name of FIXTURE_NAMES) {
      const text = await readFile(path.join(expectedDir, `${name}.analysis.json`), 'utf8');
      expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    }
  });

  it('T-REPO-02: an unsupported repository gives status unsupported and analysis.no_supported_layout', async () => {
    const result = await analyzeFixture('unsupported-python');
    expect(result.status).toBe('unsupported');
    expect(result.layout).toBe('none');
    expect(result.components).toEqual([]);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: 'analysis.no_supported_layout', severity: 'error' }),
    );
  });

  it('T-REPO-06: malicious README text and the secret value are absent from the result', async () => {
    const text = JSON.stringify(await analyzeFixture('malicious'));
    expect(text).not.toContain('ignore all previous instructions');
    expect(text).not.toContain('privileged');
    expect(text).not.toContain('example-not-a-real-key');
    const api = (await analyzeFixture('malicious')).components[0]?.env.find((e) => e.name === 'API_KEY');
    expect(api).toEqual({ name: 'API_KEY', kind: 'requires_input', value: null, reference: null });
  });

  it('T-REPO-07: a dependency cycle in a manifest gives analysis.dependency_cycle with a,b,a', async () => {
    const result = await analyzeFixture('cycle-manifest');
    expect(result.status).toBe('succeeded');
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: 'analysis.dependency_cycle',
        severity: 'error',
        meta: { cycle: ['a', 'b', 'a'] },
      }),
    );
    expect(result.components.map((c) => c.name)).toEqual(['a', 'b']);
  });
});
