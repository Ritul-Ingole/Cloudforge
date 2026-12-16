import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { nodeFs, type SourceFs } from '../../src/index.js';

export const repoRoot = path.resolve(import.meta.dirname, '../../../..');
export const fixturesDir = path.join(repoRoot, 'fixtures', 'repos');

/** Temp directories removed after each test. Call inside a describe block. */
export function useTempDirs(): () => Promise<string> {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });
  return async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cf-repo-intel-'));
    dirs.push(dir);
    return dir;
  };
}

/** Writes `files` (path to content) under `dir`, creating parent directories. */
export async function writeTree(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

/** Creates a sparse file of `size` bytes (never actually reads or writes that much). */
export async function writeSparse(file: string, size: number): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '');
  await truncate(file, size);
}

/** Wraps the real fs and records every call as `method:path`. */
export function recordingFs(): { fs: SourceFs; calls: string[] } {
  const calls: string[] = [];
  const fs: SourceFs = {
    readdir: (p) => (calls.push(`readdir:${p}`), nodeFs.readdir(p)),
    lstat: (p) => (calls.push(`lstat:${p}`), nodeFs.lstat(p)),
    readFile: (p) => (calls.push(`readFile:${p}`), nodeFs.readFile(p)),
    mkdir: (p) => (calls.push(`mkdir:${p}`), nodeFs.mkdir(p)),
    writeFile: (p, d) => (calls.push(`writeFile:${p}`), nodeFs.writeFile(p, d)),
  };
  return { fs, calls };
}
