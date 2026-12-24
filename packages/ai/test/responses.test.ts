import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadMockResponses } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function evalsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-evals-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
}

describe('loadMockResponses', () => {
  it('returns an empty table (rules only) when the directory or the files are absent', () => {
    expect(loadMockResponses(path.join(tmpdir(), 'cf-no-such-evals-dir'))).toEqual({});
    expect(loadMockResponses(evalsDir({ 'architect.cases.json': '[]', 'notes.txt': 'x' }))).toEqual({});
  });

  it('merges every *.mock-responses.json in file-name order, a later file winning a repeated key', () => {
    const dir = evalsDir({
      'architect.mock-responses.json': JSON.stringify({ a: 1, shared: 'first' }),
      'diagnostics.mock-responses.json': JSON.stringify({ b: { bad: true }, shared: 'second' }),
    });
    expect(loadMockResponses(dir)).toEqual({ a: 1, b: { bad: true }, shared: 'second' });
  });

  it('throws an error that names a file with invalid JSON', () => {
    const dir = evalsDir({ 'architect.mock-responses.json': '{ not json' });
    expect(() => loadMockResponses(dir)).toThrow(/architect\.mock-responses\.json/);
  });

  it('throws an error that names a file that is not a JSON object', () => {
    const dir = evalsDir({ 'diagnostics.mock-responses.json': '[1, 2]' });
    expect(() => loadMockResponses(dir)).toThrow(/diagnostics\.mock-responses\.json/);
  });
});
