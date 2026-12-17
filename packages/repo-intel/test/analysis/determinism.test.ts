import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { analyzeSnapshot, resultDigest } from '../../src/index.js';
import { FIXTURE_NAMES, analyzeFixture, readFixtureInput, repoRoot } from './helpers/fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('determinism', () => {
  it.each(FIXTURE_NAMES)('analyzing %s twice gives byte-identical JSON and the same digest', async (name) => {
    const input = await readFixtureInput(name);
    const first = analyzeSnapshot(input, '.');
    const second = analyzeSnapshot(structuredClone(input), '.');
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(resultDigest(second)).toBe(resultDigest(first));
    expect(resultDigest(first)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the same result when the input files and existence list arrive in another order', async () => {
    const input = await readFixtureInput('compose-basic');
    const shuffled = {
      ...input,
      files: [...input.files].reverse(),
      existence: [...input.existence].reverse(),
    };
    expect(JSON.stringify(analyzeSnapshot(shuffled, '.'))).toBe(JSON.stringify(analyzeSnapshot(input, '.')));
  });

  it('changes the digest when the analysis changes', async () => {
    const input = await readFixtureInput('demo-notes');
    const other = { ...input, commitSha: 'f'.repeat(40) };
    expect(resultDigest(analyzeSnapshot(other, '.'))).not.toBe(resultDigest(analyzeSnapshot(input, '.')));
  });

  it('never calls localeCompare or locale-sensitive case mapping', async () => {
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    const lower = vi.spyOn(String.prototype, 'toLocaleLowerCase');
    const upper = vi.spyOn(String.prototype, 'toLocaleUpperCase');
    for (const name of FIXTURE_NAMES) await analyzeFixture(name);
    expect(compare).not.toHaveBeenCalled();
    expect(lower).not.toHaveBeenCalled();
    expect(upper).not.toHaveBeenCalled();
  });

  it('gives the same digests in a process started with a different locale', async () => {
    const script = path.join(import.meta.dirname, 'helpers', 'print-digests.ts');
    const run = (locale: string) =>
      JSON.parse(
        execFileSync(process.execPath, ['--import', 'tsx', script], {
          cwd: repoRoot,
          encoding: 'utf8',
          env: { LC_ALL: locale, LANG: locale, LANGUAGE: locale.split('.')[0] ?? locale },
        }),
      ) as { locale: string; digests: Record<string, string> };

    const turkish = run('tr_TR.UTF-8');
    const posix = run('C');
    const local: Record<string, string> = {};
    for (const name of FIXTURE_NAMES) local[name] = resultDigest(await analyzeFixture(name));

    expect(turkish.locale).toBe('tr-TR');
    expect(turkish.locale).not.toBe(posix.locale);
    expect(turkish.digests).toEqual(local);
    expect(posix.digests).toEqual(local);
  }, 60_000);
});
