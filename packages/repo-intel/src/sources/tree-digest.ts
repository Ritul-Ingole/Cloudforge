import { sha256Hex } from '@cloudforge/core';

/** Orders strings by the bytes of their UTF-8 encoding (not UTF-16 code units, not locale). */
export function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * REPO_INTELLIGENCE section 3: sha256Hex of the concatenation, over files sorted by the UTF-8
 * bytes of their path, of `path + "\0" + sha256 + "\n"`. Pass regular files only.
 */
export function computeTreeDigest(files: { path: string; sha256: string }[]): string {
  const sorted = [...files].sort((a, b) => compareUtf8(a.path, b.path));
  return sha256Hex(sorted.map((f) => `${f.path}\0${f.sha256}\n`).join(''));
}
