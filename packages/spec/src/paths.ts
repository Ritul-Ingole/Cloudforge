/** Builds a JSON Pointer (RFC 6901) from path segments. The empty path is the root (""). */
export function pointer(segments: readonly (string | number)[]): string {
  return segments.map((s) => `/${String(s).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/**
 * Normalizes a POSIX relative path used for build contexts, Dockerfiles and seed files: strips `./`
 * segments, collapses `//` and trailing slashes. Rejects absolute paths, `..` segments, backslashes,
 * NUL bytes, empty input and anything over 255 characters. A path made only of `.` segments becomes `.`.
 *
 * @see docs/specs/ENV_SPEC.md#21-field-constraints-summary
 */
export function normalizeRelativePath(p: string): { ok: true; path: string } | { ok: false } {
  if (p === '' || p.length > 255 || p.startsWith('/') || p.includes('\\') || p.includes('\0'))
    return { ok: false };
  const segments = p.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.includes('..')) return { ok: false };
  const path = segments.join('/');
  if (path.length > 255) return { ok: false };
  return { ok: true, path: path === '' ? '.' : path };
}
