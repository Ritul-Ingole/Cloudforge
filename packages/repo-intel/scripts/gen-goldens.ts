/**
 * Generates `fixtures/expected/<fixture>.analysis.json` for every fixture repository.
 * Run: pnpm --filter @cloudforge/repo-intel exec tsx scripts/gen-goldens.ts
 *
 * Reads only `fixtures/repos` and writes only into `fixtures/expected`. No network access.
 * Goldens are reviewed by hand against SAMPLE_APP section 4; never edit them manually.
 */
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeSnapshot } from '../src/analysis/analyze.js';
import { createFixtureSource } from '../src/sources/fixture-source.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const reposDir = path.join(root, 'fixtures', 'repos');
const expectedDir = path.join(root, 'fixtures', 'expected');

const entries = await readdir(reposDir, { withFileTypes: true });
const names = entries
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

await mkdir(expectedDir, { recursive: true });
for (const name of names) {
  const source = createFixtureSource(reposDir, name);
  const { commitSha } = await source.resolve({ type: 'branch', name: 'main' });
  const result = analyzeSnapshot(await source.readForAnalysis(commitSha, '.'), '.');
  const target = path.join(expectedDir, `${name}.analysis.json`);
  await writeFile(target, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`${name}: ${result.layout} ${result.status} -> ${path.relative(root, target)}`);
}
