import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LIMITS } from './limits.js';
import { compareUtf8 } from './tree-digest.js';
import { SourceError, type Finding } from './types.js';

export type EntryStat = {
  size: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

/** The only filesystem operations the sources use. Tests pass a recording implementation. */
export interface SourceFs {
  readdir(dir: string): Promise<string[]>;
  /** Never follows links. */
  lstat(p: string): Promise<EntryStat>;
  readFile(p: string): Promise<Uint8Array>;
  mkdir(dir: string): Promise<void>;
  /** Creates a new file with mode 0o644 (no executable bit); fails if it exists. */
  writeFile(p: string, data: Uint8Array): Promise<void>;
}

export const nodeFs: SourceFs = {
  readdir: (dir) => readdir(dir),
  lstat: (p) => lstat(p),
  readFile: (p) => readFile(p),
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true });
  },
  writeFile: (p, data) => writeFile(p, data, { flag: 'wx', mode: 0o644 }),
};

export type WalkEntry = { path: string; abs: string; size: number };
export type WalkResult = { files: WalkEntry[]; totalBytes: number; findings: Finding[] };

function skipped(rel: string, what: string): Finding {
  return {
    code: 'source.entry_skipped',
    severity: 'warning',
    message: `Skipped ${what}: ${rel}`,
    file: rel,
  };
}

/**
 * Iterative walk using lstat only. Symlinks, devices, FIFOs and sockets are skipped with a
 * finding and never opened or followed. Paths in the result use `/`.
 * Throws REPO_TOO_LARGE when a limit is exceeded.
 */
export async function walk(root: string, fs: SourceFs): Promise<WalkResult> {
  const files: WalkEntry[] = [];
  const findings: Finding[] = [];
  let totalBytes = 0;
  const pending: string[] = [''];

  for (let rel = pending.pop(); rel !== undefined; rel = pending.pop()) {
    const dirAbs = rel === '' ? root : path.join(root, ...rel.split('/'));
    const names = (await fs.readdir(dirAbs)).sort(compareUtf8);
    for (const name of names) {
      const childRel = rel === '' ? name : `${rel}/${name}`;
      const childAbs = path.join(dirAbs, name);
      const st = await fs.lstat(childAbs);
      if (st.isSymbolicLink()) {
        findings.push(skipped(childRel, 'symbolic link'));
      } else if (st.isDirectory()) {
        pending.push(childRel);
      } else if (st.isFile()) {
        if (files.length + 1 > LIMITS.files) {
          throw new SourceError('REPO_TOO_LARGE', 'Repository has too many files');
        }
        if (st.size > LIMITS.fileBytes) {
          throw new SourceError('REPO_TOO_LARGE', `File is too large: ${childRel}`);
        }
        totalBytes += st.size;
        if (totalBytes > LIMITS.extractedBytes) {
          throw new SourceError('REPO_TOO_LARGE', 'Repository is too large');
        }
        files.push({ path: childRel, abs: childAbs, size: st.size });
      } else {
        findings.push(skipped(childRel, 'special file'));
      }
    }
  }

  files.sort((a, b) => compareUtf8(a.path, b.path));
  findings.sort((a, b) => compareUtf8(a.file ?? '', b.file ?? ''));
  return { files, totalBytes, findings };
}
