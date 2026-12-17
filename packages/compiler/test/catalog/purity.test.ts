import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const srcDir = path.resolve(import.meta.dirname, '../../src');

const BARE_BUILTINS = [
  'fs',
  'path',
  'crypto',
  'child_process',
  'os',
  'net',
  'http',
  'https',
  'url',
  'util',
  'stream',
  'zlib',
];

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listFiles(path.join(dir, e.name)) : [path.join(dir, e.name)]))
    .sort();
}

/** Removes comments so words in documentation do not trigger the checks. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const files = listFiles(srcDir).filter((f) => f.endsWith('.ts'));

describe('compiler package purity (AC-4)', () => {
  it('finds the source files', () => {
    const found = files.map((f) => path.relative(srcDir, f).split(path.sep).join('/'));
    // Files that existed before CF-035, and the stage files added by CF-035 (proves subfolders are scanned).
    for (const expected of [
      'catalog/allowed-types.ts',
      'catalog/catalog.ts',
      'catalog/types.ts',
      'index.ts',
      'version.ts',
      'stages/resolve.ts',
      'stages/capability.ts',
      'types.ts',
    ]) {
      expect(found, expected).toContain(expected);
    }
    expect(found.length).toBeGreaterThanOrEqual(5);
  });

  it.each(files.map((f) => [path.relative(srcDir, f), f] as const))(
    '%s has no node: or bare builtin imports and no process.env',
    (_name, file) => {
      const text = stripComments(readFileSync(file, 'utf8'));
      const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map(
        (m) => m[1] ?? '',
      );
      for (const specifier of specifiers) {
        expect(specifier.startsWith('node:'), `${specifier} is a node: import`).toBe(false);
        expect(BARE_BUILTINS, `${specifier} is a Node builtin`).not.toContain(specifier);
        expect(
          BARE_BUILTINS.some((b) => specifier.startsWith(`${b}/`)),
          `${specifier} is a Node builtin`,
        ).toBe(false);
      }
      expect(text).not.toMatch(/\bprocess\.env\b/);
      expect(text).not.toMatch(/\brequire\s*\(/);
    },
  );

  it('imports only workspace packages and relative files', () => {
    const allowed = new Set(['@cloudforge/core', '@cloudforge/contracts', '@cloudforge/spec']);
    for (const file of files) {
      const text = stripComments(readFileSync(file, 'utf8'));
      for (const match of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
        const specifier = match[1] ?? '';
        expect(
          specifier.startsWith('.') || allowed.has(specifier),
          `${path.basename(file)} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });
});
