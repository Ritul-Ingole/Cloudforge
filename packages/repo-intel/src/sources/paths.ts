import path from 'node:path';
import { LIMITS } from './limits.js';

/**
 * Joins `rel` onto `root`. Returns null when the result is outside `root` after normalization,
 * or when `rel` is absolute, contains a backslash or a NUL byte.
 */
export function safeJoin(root: string, rel: string): string | null {
  if (rel.includes('\\') || rel.includes('\0') || rel.startsWith('/') || path.isAbsolute(rel)) return null;
  const base = path.resolve(root);
  const joined = path.resolve(base, rel);
  const back = path.relative(base, joined);
  if (back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) return null;
  return joined;
}

// Matching is case-sensitive on purpose: `dockerfile` or `Package.json` are not read, so the
// result is the same on case-sensitive and case-insensitive filesystems.
const CONFIG_NAMES = new Set([
  'cloudforge.yaml',
  'cloudforge.yml',
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
  'package.json',
]);

/**
 * True when the analyzer may read this file. `relPath` is relative to the analysis root and
 * uses `/`. Allowed: the config names at the root, and `Dockerfile` up to
 * `LIMITS.dockerfileSearchDepth` directories deep.
 */
export function isAllowlistedForAnalysis(relPath: string): boolean {
  const segments = relPath.split('/');
  const name = segments[segments.length - 1];
  if (name === undefined || segments.some((s) => s === '' || s === '.' || s === '..')) return false;
  if (segments.length === 1) return CONFIG_NAMES.has(name) || name === 'Dockerfile';
  return name === 'Dockerfile' && segments.length - 1 <= LIMITS.dockerfileSearchDepth;
}
