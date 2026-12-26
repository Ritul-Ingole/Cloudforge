import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { LIMITS, extractTarballSafely, type ExtractLimits } from '../../src/index.js';
import { buildTar, type TarEntry } from '../helpers/test-utils.js';
import { useTempDirs } from './helpers.js';

const posix = process.platform !== 'win32';
const tempDir = useTempDirs();
const TOP = 'owner-repo-0123456';

/** Writes an archive and returns the layout: <root>/archive.tgz, <root>/dest. */
async function setup(
  entries: TarEntry[],
  opts: { gzip?: boolean } = { gzip: true },
): Promise<{ root: string; file: string; dest: string }> {
  const root = await tempDir();
  const file = path.join(root, 'archive.tgz');
  await writeFile(file, buildTar(entries, opts));
  return { root, file, dest: path.join(root, 'dest') };
}

const top = (name: string, content = 'x'): TarEntry => ({ name: `${TOP}/${name}`, content });
const dirEntry: TarEntry = { name: `${TOP}/`, type: 'dir' };

async function rootListing(root: string): Promise<string[]> {
  return (await readdir(root)).sort();
}

const small: ExtractLimits = { ...LIMITS, files: 100, fileBytes: 8_000, extractedBytes: 10_000 };

describe('extractTarballSafely', () => {
  it('extracts regular files and directories and strips the top directory', async () => {
    const { file, dest } = await setup([
      dirEntry,
      top('cloudforge.yaml', 'name: a'),
      { name: `${TOP}/api/`, type: 'dir' },
      top('api/Dockerfile', 'FROM node'),
    ]);
    const result = await extractTarballSafely(file, dest);
    expect(result).toEqual({ fileCount: 2, totalBytes: 16, findings: [] });
    expect(await readFile(path.join(dest, 'cloudforge.yaml'), 'utf8')).toBe('name: a');
    expect(await readFile(path.join(dest, 'api', 'Dockerfile'), 'utf8')).toBe('FROM node');
    expect(await readdir(dest)).not.toContain(TOP);
  });

  it('also reads an uncompressed tar', async () => {
    const { file, dest } = await setup([dirEntry, top('a.txt', 'plain')], { gzip: false });
    expect((await extractTarballSafely(file, dest)).fileCount).toBe(1);
    expect(await readFile(path.join(dest, 'a.txt'), 'utf8')).toBe('plain');
  });

  it('T-REPO-03: skips ../ and absolute-path entries with findings and writes nothing outside dest', async () => {
    const { root, file, dest } = await setup([
      dirEntry,
      top('ok.txt', 'fine'),
      { name: '../escape.txt', content: 'evil' },
      { name: `${TOP}/../escape2.txt`, content: 'evil' },
      { name: `${TOP}/a/../../../escape3.txt`, content: 'evil' },
      { name: '/etc/cf-test-passwd', content: 'evil' },
      { name: `${TOP}/\\..\\escape4.txt`, content: 'evil' },
      { name: 'C:/escape5.txt', content: 'evil' },
    ]);
    const result = await extractTarballSafely(file, dest);
    expect(result.fileCount).toBe(1);
    expect(await readdir(dest)).toEqual(['ok.txt']);
    expect(result.findings).toHaveLength(6);
    for (const finding of result.findings) {
      expect(finding).toMatchObject({ code: 'source.entry_skipped', severity: 'warning' });
      expect(finding.message).toContain('unsafe path');
    }
    expect(await rootListing(root)).toEqual(['archive.tgz', 'dest']);
    expect(
      await rootListing(path.dirname(root)).then((l) => l.filter((n) => n.startsWith('escape'))),
    ).toEqual([]);
  });

  it('T-REPO-03: skips symlink, hardlink, FIFO and device entries with findings', async () => {
    const { root, file, dest } = await setup([
      dirEntry,
      top('ok.txt', 'fine'),
      { name: `${TOP}/link-to-etc`, type: 'symlink', linkname: '/etc' },
      { name: `${TOP}/hard`, type: 'hardlink', linkname: `${TOP}/ok.txt` },
      { name: `${TOP}/pipe`, type: 'fifo' },
      { name: `${TOP}/null`, type: 'chardev' },
      { name: `${TOP}/disk`, type: 'blockdev' },
    ]);
    const result = await extractTarballSafely(file, dest);
    expect(result.fileCount).toBe(1);
    expect(await readdir(dest)).toEqual(['ok.txt']);
    expect(result.findings.map((f) => [f.file, f.message])).toEqual([
      ['disk', 'Skipped special file: disk'],
      ['hard', 'Skipped hard link: hard'],
      ['link-to-etc', 'Skipped symbolic link: link-to-etc'],
      ['null', 'Skipped special file: null'],
      ['pipe', 'Skipped special file: pipe'],
    ]);
    expect(await rootListing(root)).toEqual(['archive.tgz', 'dest']);
  });

  it('bounds and cleans control characters in finding paths', async () => {
    const { file, dest } = await setup([
      dirEntry,
      { name: `${TOP}/${'a'.repeat(60)}\nline.lnk`, type: 'symlink', linkname: 'x' },
    ]);
    const { findings } = await extractTarballSafely(file, dest);
    expect(findings[0]?.message).not.toContain('\n');
    expect(findings[0]?.message).toContain('?line.lnk');
  });

  it.skipIf(!posix)('does not write through a symlink that already exists in dest', async () => {
    const { root, file, dest } = await setup([dirEntry, top('sub/file.txt', 'evil')]);
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await mkdir(dest);
    await symlink(outside, path.join(dest, 'sub'));
    await extractTarballSafely(file, dest).catch(() => undefined);
    expect(await readdir(outside)).toEqual([]);
  });

  it('T-REPO-04: 5001 files give REPO_TOO_LARGE, leave dest empty, and stay fast', async () => {
    const entries: TarEntry[] = [dirEntry];
    for (let i = 0; i <= LIMITS.files; i += 1) entries.push(top(`f/${String(i)}.txt`, ''));
    const { file, dest } = await setup(entries);
    const started = Date.now();
    await expect(extractTarballSafely(file, dest)).rejects.toMatchObject({
      name: 'SourceError',
      code: 'REPO_TOO_LARGE',
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await readdir(dest)).toEqual([]);
  });

  it('accepts exactly 5000 files', async () => {
    const entries: TarEntry[] = [dirEntry];
    for (let i = 0; i < LIMITS.files; i += 1) entries.push(top(`f/${String(i)}.txt`, ''));
    const { file, dest } = await setup(entries);
    const started = Date.now();
    expect((await extractTarballSafely(file, dest)).fileCount).toBe(LIMITS.files);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('T-REPO-04: a file over 5 MiB gives REPO_TOO_LARGE and removes partial output', async () => {
    const { file, dest } = await setup([
      dirEntry,
      top('first.txt', 'written before the big one'),
      top('big.bin', 'x'.repeat(LIMITS.fileBytes + 1)),
    ]);
    await expect(extractTarballSafely(file, dest)).rejects.toMatchObject({ code: 'REPO_TOO_LARGE' });
    expect(await readdir(dest)).toEqual([]);
  });

  it('T-REPO-04: extracted bytes over the limit give REPO_TOO_LARGE and remove partial output', async () => {
    const { file, dest } = await setup([
      dirEntry,
      top('a.txt', 'a'.repeat(6000)),
      top('b.txt', 'b'.repeat(6000)),
    ]);
    await expect(extractTarballSafely(file, dest, small)).rejects.toMatchObject({ code: 'REPO_TOO_LARGE' });
    expect(await readdir(dest)).toEqual([]);
  });

  it('T-REPO-04: an archive over the archive limit gives REPO_TOO_LARGE before reading it', async () => {
    const { file, dest } = await setup([dirEntry, top('a.txt', 'a'.repeat(5000))], { gzip: false });
    await expect(extractTarballSafely(file, dest, { ...LIMITS, archiveBytes: 1000 })).rejects.toMatchObject({
      code: 'REPO_TOO_LARGE',
    });
    expect(existsSync(dest)).toBe(false);
  });

  it('T-REPO-04: a gzip bomb of skipped entries hits the decompressed-bytes cap', async () => {
    // Every entry is skipped (unsafe path), so only the cap on decompressed bytes can stop this.
    const entries: TarEntry[] = [dirEntry];
    for (let i = 0; i < 30; i += 1)
      entries.push({ name: `../skip${String(i)}`, content: 'Z'.repeat(1_000_000) });
    const { file, dest } = await setup(entries);
    const limits: ExtractLimits = { ...LIMITS, files: 10, extractedBytes: 1_000_000 };
    await expect(extractTarballSafely(file, dest, limits)).rejects.toMatchObject({
      code: 'REPO_TOO_LARGE',
      message: 'Archive expands too much',
    });
    expect(await readdir(dest)).toEqual([]);
  });

  it('fails with SOURCE_FETCH_FAILED for a corrupt archive and leaves dest empty', async () => {
    const root = await tempDir();
    const file = path.join(root, 'bad.tgz');
    await writeFile(file, Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('not really gzip data')]));
    await expect(extractTarballSafely(file, path.join(root, 'dest'))).rejects.toMatchObject({
      code: 'SOURCE_FETCH_FAILED',
    });
    expect(await readdir(path.join(root, 'dest'))).toEqual([]);
  });

  it('fails with SOURCE_NOT_FOUND when the archive file is missing', async () => {
    const root = await tempDir();
    await expect(
      extractTarballSafely(path.join(root, 'nope.tgz'), path.join(root, 'dest')),
    ).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
  });
});

describe('extractTarballSafely: compression formats and truncation', () => {
  const valid = (): Buffer => buildTar([dirEntry, top('ok.txt', 'fine')]);

  /** The archive must be refused with SOURCE_FETCH_FAILED and leave the destination empty. */
  async function expectRefused(file: string, dest: string): Promise<void> {
    await expect(extractTarballSafely(file, dest)).rejects.toMatchObject({
      name: 'SourceError',
      code: 'SOURCE_FETCH_FAILED',
    });
    expect(await readdir(dest)).toEqual([]);
  }

  async function archive(bytes: Buffer): Promise<{ file: string; dest: string }> {
    const root = await tempDir();
    const file = path.join(root, 'archive.tgz');
    await writeFile(file, bytes);
    return { file, dest: path.join(root, 'dest') };
  }

  it('refuses a valid zstd-compressed tar: zstd is never decoded and dest stays empty', async () => {
    const { file, dest } = await archive(zstdCompressSync(valid()));
    await expectRefused(file, dest);
  });

  it('refuses a file that has the zstd magic but is not a zstd stream', async () => {
    const noise = Buffer.alloc(256, 0x5a);
    const { file, dest } = await archive(Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), noise]));
    await expectRefused(file, dest);
  });

  it('refuses a valid brotli-compressed tar: brotli is never decoded and dest stays empty', async () => {
    const { file, dest } = await archive(brotliCompressSync(valid()));
    await expectRefused(file, dest);
  });

  it('refuses a truncated gzip archive and leaves dest empty', async () => {
    const whole = gzipSync(buildTar([dirEntry, top('a.txt', 'a'.repeat(4000))]));
    const { file, dest } = await archive(whole.subarray(0, Math.floor(whole.length / 2)));
    await expectRefused(file, dest);
  });

  it('refuses an uncompressed tar cut inside an entry body and leaves dest empty', async () => {
    const whole = buildTar([dirEntry, top('first.txt', 'x'), top('big.txt', 'q'.repeat(3000))], {
      gzip: false,
    });
    const { file, dest } = await archive(whole.subarray(0, 512 + 512 + 512 + 1500));
    await expectRefused(file, dest);
  });

  it('refuses an archive cut at an entry boundary, which has no end-of-archive blocks', async () => {
    const whole = buildTar([dirEntry, top('a.txt', 'a'), top('b.txt', 'b')], { gzip: false });
    const { file, dest } = await archive(whole.subarray(0, whole.length - 1024));
    await expectRefused(file, dest);
  });

  it('refuses a gzip stream nested in the archive', async () => {
    const { file, dest } = await archive(gzipSync(gzipSync(valid())));
    await expect(extractTarballSafely(file, dest)).rejects.toMatchObject({
      name: 'SourceError',
      code: 'SOURCE_FETCH_FAILED',
      message: 'Archive contains a nested compressed stream',
    });
    expect(await readdir(dest)).toEqual([]);
  });

  it('refuses a gzip archive whose decompressed bytes start with gzip magic and carry a valid tar header', async () => {
    // The Parser accepts this header, so only the guard stops it. Without the guard, the tar reader would inflate
    // the decompressed input with no cap, and the failure would carry the generic message below.
    const tarBytes = valid();
    tarBytes[0] = 0x1f;
    tarBytes[1] = 0x8b;
    tarBytes.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += tarBytes[i] ?? 0;
    tarBytes.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    const { file, dest } = await archive(gzipSync(tarBytes));
    await expect(extractTarballSafely(file, dest)).rejects.toMatchObject({
      name: 'SourceError',
      code: 'SOURCE_FETCH_FAILED',
      message: 'Archive contains a nested compressed stream',
    });
    expect(await readdir(dest)).toEqual([]);
  });
});
