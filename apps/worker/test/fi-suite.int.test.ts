import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * CF-056: every failure-injection id of QUEUE_AND_WORKER section 14 (FI-01 to FI-13) must be named by at least one
 * test title. This file runs nothing new and reads titles only: the string literal of `it`, `test` and
 * `describe` calls. Comments are ignored, and this file is skipped.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#14-failure-injection-tests-cf-044cf-056-cf-066
 */
const FI_IDS = Array.from({ length: 13 }, (_, i) => `FI-${String(i + 1).padStart(2, '0')}`);

/**
 * Ids owned by CF-066 (the real-Docker variants). Empty on purpose: all thirteen ids have a test on the
 * simulated target, so nothing is excluded. Adding an id here is a deliberate decision that needs a reason.
 */
const OWNED_BY_CF_066: readonly string[] = [];

const ROOT = path.resolve(import.meta.dirname, '../../..');
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.git', '.cloudforge', 'coverage', 'generated']);
const SELF = path.resolve(import.meta.filename);

const codePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Test files under the repository, in code-point order, without this file. */
export function testFiles(dir: string = ROOT): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) found.push(...testFiles(path.join(dir, entry.name)));
    } else if (/\.test\.(ts|tsx|mjs|js)$/.test(entry.name)) {
      const file = path.join(dir, entry.name);
      if (path.resolve(file) !== SELF) found.push(file);
    }
  }
  return found.sort(codePoint);
}

/** The source without `//` and block comments. String and template literals are kept as they are. */
export function stripComments(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const c = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (c === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
    } else if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          out += source[i] ?? '';
          i += 1;
        }
        out += source[i] ?? '';
        i += 1;
      }
      out += quote;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** The first string literal argument of every `it`, `test` and `describe` call (also `.skip`, `.only`, ...). */
export function testTitles(source: string): string[] {
  const call =
    /\b(?:it|test|describe)(?:\.(?:skip|only|concurrent|todo|fails))*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
  return [...stripComments(source).matchAll(call)].map((m) => m[2] ?? '');
}

/** Failure-injection ids named in a title. `FI-01` never matches inside `FI-010` or `XFI-01`. */
export function fiIdsIn(title: string): string[] {
  return [...title.matchAll(/(?<![A-Za-z0-9])FI-(\d{2})(?!\d)/g)].map((m) => `FI-${m[1] ?? ''}`);
}

describe('the failure-injection id matcher', () => {
  it('reads titles only: comments, plain strings and longer ids do not count', () => {
    const source = [
      "// it('FI-01 in a line comment', () => {});",
      "/* it('FI-02 in a block comment', () => {}); */",
      "const text = 'FI-03 in a string';",
      "it('FI-04 and FI-05 in a title', () => {});",
      'it.skip(`FI-06 in a template`, () => {});',
      'describe(\'FI-07 suite\', () => { test("FI-08 test", () => {}); });',
      "it('FI-010 is a different id', () => {});",
      "it('XFI-09 is not an id', () => {});",
    ].join('\n');
    const ids = testTitles(source).flatMap(fiIdsIn);
    expect(ids).toEqual(['FI-04', 'FI-05', 'FI-06', 'FI-07', 'FI-08']);
  });

  it('handles escaped quotes inside a title', () => {
    expect(testTitles("it('FI-01 it\\'s fine', () => {});").flatMap(fiIdsIn)).toEqual(['FI-01']);
  });
});

describe('failure-injection coverage (CF-056)', () => {
  const named = new Map<string, string[]>();
  for (const file of testFiles()) {
    for (const title of testTitles(readFileSync(file, 'utf8'))) {
      for (const id of fiIdsIn(title)) {
        named.set(id, [...(named.get(id) ?? []), `${path.relative(ROOT, file)}: ${title}`]);
      }
    }
  }

  it('the CF-066 exclusion list is explicit and empty', () => {
    expect(OWNED_BY_CF_066).toEqual([]);
  });

  it.each(FI_IDS.filter((id) => !OWNED_BY_CF_066.includes(id)))(
    '%s is named by at least one test title',
    (id) => {
      expect(named.get(id)?.length ?? 0, `no test title names ${id}`).toBeGreaterThan(0);
    },
  );

  it('every id found in a title is one of FI-01 to FI-13', () => {
    expect([...named.keys()].sort(codePoint).filter((id) => !FI_IDS.includes(id))).toEqual([]);
  });
});
