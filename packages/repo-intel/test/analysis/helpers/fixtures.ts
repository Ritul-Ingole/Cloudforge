import path from 'node:path';
import type { AnalysisResult } from '@cloudforge/contracts';
import { analyzeSnapshot, createFixtureSource, type AnalysisInput } from '../../../src/index.js';

export const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
export const fixturesDir = path.join(repoRoot, 'fixtures', 'repos');
export const expectedDir = path.join(repoRoot, 'fixtures', 'expected');

export const FIXTURE_NAMES = [
  'ambiguous-manifest',
  'compose-basic',
  'cycle-manifest',
  'demo-notes',
  'malicious',
  'node-single',
  'too-many-services',
  'unsupported-python',
] as const;

export async function readFixtureInput(name: string): Promise<AnalysisInput> {
  const source = createFixtureSource(fixturesDir, name);
  const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
  return source.readForAnalysis(commitSha, '.');
}

export async function analyzeFixture(name: string): Promise<AnalysisResult> {
  return analyzeSnapshot(await readFixtureInput(name), '.');
}

/** Builds an in-memory analysis input. `extraFiles` only count for existence checks. */
export function inputOf(files: Record<string, string>, extraFiles: string[] = []): AnalysisInput {
  return {
    commitSha: 'c'.repeat(40),
    treeDigest: 'd'.repeat(64),
    files: Object.entries(files).map(([p, content]) => ({ path: p, content })),
    existence: [...Object.keys(files), ...extraFiles],
    findings: [],
  };
}
