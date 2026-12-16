import { GithubError } from './errors.js';

const MAX_PAGE = 100_000;

export function encodeCursor(page: number): string {
  return Buffer.from(JSON.stringify({ page }), 'utf8').toString('base64url');
}

/** Decodes an opaque cursor to a 1-based page number. No cursor means page 1. */
export function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 1;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const page = typeof parsed === 'object' && parsed !== null ? (parsed as { page?: unknown }).page : null;
    if (typeof page === 'number' && Number.isInteger(page) && page >= 1 && page <= MAX_PAGE) return page;
  } catch {
    // fall through to the error below
  }
  throw new GithubError('NOT_FOUND');
}

/** Reads the `rel="next"` page number from a `Link` header, or null when there is no next page. */
export function nextPageFromLink(link: string | null | undefined): number | null {
  if (link === undefined || link === null) return null;
  for (const part of link.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match?.[1] === undefined) continue;
    try {
      const page = Number(new URL(match[1]).searchParams.get('page'));
      if (Number.isInteger(page) && page >= 1 && page <= MAX_PAGE) return page;
    } catch {
      return null;
    }
  }
  return null;
}

/** Page size for GitHub: 1 to 100. */
export function clampLimit(limit: number): number {
  return Math.min(100, Math.max(1, Math.trunc(limit)));
}
