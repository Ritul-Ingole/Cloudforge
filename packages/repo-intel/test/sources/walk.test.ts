import { execFileSync } from 'node:child_process';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIMITS, nodeFs, SourceError, walk } from '../../src/index.js';
import { recordingFs, useTempDirs, writeSparse, writeTree } from './helpers.js';

const posix = process.platform !== 'win32';
const tempDir = useTempDirs();

describe('walk', () => {
  it('lists regular files with / paths and sorted by UTF-8 bytes', async () => {
    const dir = await tempDir();
    await writeTree(dir, { 'b.txt': '1', 'a/z.txt': '22', 'a/y.txt': '333' });
    const result = await walk(dir, nodeFs);
    expect(result.files.map((f) => f.path)).toEqual(['a/y.txt', 'a/z.txt', 'b.txt']);
    expect(result.files.map((f) => f.size)).toEqual([3, 2, 1]);
    expect(result.totalBytes).toBe(6);
    expect(result.findings).toEqual([]);
  });

  it.skipIf(!posix)(
    'T-REPO-05: skips a symlink with source.entry_skipped and only ever calls lstat on it',
    async () => {
      const dir = await tempDir();
      const outside = await tempDir();
      await writeTree(dir, { 'ok.txt': 'ok' });
      await writeTree(outside, { 'canary.txt': 'CANARY-ee1f' });
      await symlink('/etc', path.join(dir, 'link-to-etc'));
      await symlink(path.join(outside, 'canary.txt'), path.join(dir, 'link-to-file'));
      await symlink(outside, path.join(dir, 'link-to-dir'));

      const { fs, calls } = recordingFs();
      const result = await walk(dir, fs);

      expect(result.files.map((f) => f.path)).toEqual(['ok.txt']);
      expect(result.findings.map((f) => [f.code, f.file])).toEqual([
        ['source.entry_skipped', 'link-to-dir'],
        ['source.entry_skipped', 'link-to-etc'],
        ['source.entry_skipped', 'link-to-file'],
      ]);
      for (const name of ['link-to-etc', 'link-to-file', 'link-to-dir']) {
        const link = path.join(dir, name);
        expect(calls).toContain(`lstat:${link}`);
        expect(calls.filter((c) => c.includes(link) && !c.startsWith('lstat:'))).toEqual([]);
      }
      expect(calls.some((c) => c.includes('/etc') || c.includes(outside))).toBe(false);
      expect(calls.some((c) => c.startsWith('readFile:'))).toBe(false);
    },
  );

  it.skipIf(!posix)('skips a FIFO without opening it', async () => {
    const dir = await tempDir();
    await writeTree(dir, { 'ok.txt': 'ok' });
    execFileSync('mkfifo', [path.join(dir, 'pipe')]);
    const { fs, calls } = recordingFs();
    const result = await walk(dir, fs);
    expect(result.files.map((f) => f.path)).toEqual(['ok.txt']);
    expect(result.findings).toEqual([
      expect.objectContaining({ code: 'source.entry_skipped', file: 'pipe' }),
    ]);
    expect(calls.filter((c) => c.endsWith('pipe'))).toEqual([`lstat:${path.join(dir, 'pipe')}`]);
  });

  describe('limits', () => {
    it('accepts 5000 files and rejects 5001 with REPO_TOO_LARGE', async () => {
      const dir = await tempDir();
      await mkdir(path.join(dir, 'f'));
      await Promise.all(
        Array.from({ length: LIMITS.files + 1 }, (_, i) =>
          writeFile(path.join(dir, 'f', `${String(i)}.txt`), ''),
        ),
      );
      await expect(walk(dir, nodeFs)).rejects.toMatchObject({
        name: 'SourceError',
        code: 'REPO_TOO_LARGE',
      });
      await rm(path.join(dir, 'f', '0.txt'));
      expect((await walk(dir, nodeFs)).files).toHaveLength(LIMITS.files);
    });

    it('accepts a 5 MiB file and rejects one byte more', async () => {
      const dir = await tempDir();
      await writeSparse(path.join(dir, 'big.bin'), LIMITS.fileBytes);
      expect((await walk(dir, nodeFs)).totalBytes).toBe(LIMITS.fileBytes);
      await writeSparse(path.join(dir, 'bigger.bin'), LIMITS.fileBytes + 1);
      await expect(walk(dir, nodeFs)).rejects.toMatchObject({ code: 'REPO_TOO_LARGE' });
    });

    it('accepts 100 MiB in total and rejects one byte more', async () => {
      const dir = await tempDir();
      const parts = LIMITS.extractedBytes / LIMITS.fileBytes;
      for (let i = 0; i < parts; i += 1) {
        await writeSparse(path.join(dir, `part-${String(i)}.bin`), LIMITS.fileBytes);
      }
      expect((await walk(dir, nodeFs)).totalBytes).toBe(LIMITS.extractedBytes);
      await writeSparse(path.join(dir, 'one-more.bin'), 1);
      const error = await walk(dir, nodeFs).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SourceError);
      expect(error).toMatchObject({ code: 'REPO_TOO_LARGE' });
    });
  });
});
