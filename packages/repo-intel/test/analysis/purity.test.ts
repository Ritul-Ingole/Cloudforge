import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const analysisDir = path.resolve(import.meta.dirname, '../../src/analysis');
const sourcesDir = path.resolve(import.meta.dirname, '../../src/sources');

const FORBIDDEN_MODULES = [
  'node:child_process',
  'child_process',
  'node:net',
  'net',
  'node:http',
  'http',
  'node:https',
  'https',
  'node:dns',
  'dns',
  'node:worker_threads',
  'worker_threads',
  'node:fs',
  'node:fs/promises',
  'fs',
  'fs/promises',
];

/** Removes block and line comments so words in documentation do not trigger the checks. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function importsOf(text: string): string[] {
  return [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');
}

const files = readdirSync(analysisDir)
  .filter((f) => f.endsWith('.ts'))
  .sort()
  .map((f) => path.join(analysisDir, f));

describe('analyzer purity', () => {
  it('finds the analysis modules', () => {
    expect(files.map((f) => path.basename(f))).toEqual(
      expect.arrayContaining([
        'analyze.ts',
        'compose.ts',
        'digest.ts',
        'evidence.ts',
        'findings.ts',
        'layout.ts',
        'manifest.ts',
        'node-single.ts',
        'secrets.ts',
        'sort.ts',
        'types.ts',
      ]),
    );
  });

  it.each(files.map((f) => [path.basename(f), f] as const))(
    '%s imports no process, network, filesystem or worker module and uses no fetch or process.env',
    (_name, file) => {
      const text = stripComments(readFileSync(file, 'utf8'));
      for (const specifier of importsOf(text)) {
        expect(FORBIDDEN_MODULES, `${path.basename(file)} imports ${specifier}`).not.toContain(specifier);
      }
      expect(text).not.toMatch(/\bfetch\s*\(/);
      expect(text).not.toMatch(/\bprocess\.env\b/);
      expect(text).not.toMatch(/(?<![.\w])(?:eval|spawn|exec|execFile|fork)\s*\(/);
      expect(text).not.toMatch(/new\s+Function\s*\(/);
      expect(text).not.toMatch(/\blocaleCompare\b|\btoLocale\w*\b|\bIntl\./);
    },
  );

  it('does not reach child_process or net through the relative imports of the analysis modules', () => {
    const seen = new Set<string>();
    const queue = [...files];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const specifier of importsOf(stripComments(readFileSync(file, 'utf8')))) {
        if (!specifier.startsWith('.')) {
          expect(['node:child_process', 'node:net', 'child_process', 'net']).not.toContain(specifier);
          continue;
        }
        queue.push(path.resolve(path.dirname(file), specifier.replace(/\.js$/, '.ts')));
      }
    }
    // Outside src/analysis it reaches only the UTF-8 comparison helper and the input types.
    expect([...seen].filter((f) => !f.startsWith(analysisDir)).sort()).toEqual([
      path.join(sourcesDir, 'tree-digest.ts'),
      path.join(sourcesDir, 'types.ts'),
    ]);
  });
});
