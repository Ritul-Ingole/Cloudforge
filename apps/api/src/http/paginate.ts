import { decodeCursor, encodeCursor } from '@cloudforge/contracts';
import { AppError, isUuid } from '@cloudforge/core';

const MAX_CURSOR_LENGTH = 512;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** What the sort key of a list must look like; a cursor with another kind of key is rejected. */
export type KeyKind = 'iso-date' | 'string' | 'number';

function invalidCursor(): AppError {
  return new AppError('VALIDATION_FAILED', 'The request is invalid.', {
    details: [{ path: '/cursor', code: 'invalid_cursor', message: 'The cursor is not valid.' }],
  });
}

function keyMatches(k: string | number, kind: KeyKind): boolean {
  switch (kind) {
    case 'number':
      return typeof k === 'number' && Number.isFinite(k);
    case 'string':
      return typeof k === 'string';
    case 'iso-date':
      return typeof k === 'string' && ISO_DATE.test(k) && new Date(k).toISOString() === k;
  }
}

/**
 * Cursor pagination: fetches `limit + 1` rows after the cursor position and returns at most `limit`
 * items plus the cursor of the last one when more rows exist. A cursor that is malformed, too long,
 * has a key of the wrong kind or a non-UUID id is `VALIDATION_FAILED`.
 *
 * @see docs/specs/API.md#11-pagination-sorting-filtering
 */
export async function paginate<T>(opts: {
  limit: number;
  cursor?: string | undefined;
  sort: { field: string; dir: 'asc' | 'desc' };
  keyKind?: KeyKind;
  fetch: (after: { k: string | number; id: string } | null, take: number) => Promise<T[]>;
  keyOf: (row: T) => string | number;
  idOf: (row: T) => string;
}): Promise<{ items: T[]; nextCursor: string | null }> {
  let after: { k: string | number; id: string } | null = null;
  if (opts.cursor !== undefined) {
    const decoded = opts.cursor.length > MAX_CURSOR_LENGTH ? null : decodeCursor(opts.cursor);
    if (decoded === null || !isUuid(decoded.id) || !keyMatches(decoded.k, opts.keyKind ?? 'string')) {
      throw invalidCursor();
    }
    after = decoded;
  }
  const rows = await opts.fetch(after, opts.limit + 1);
  const items = rows.slice(0, opts.limit);
  const last = items.at(-1);
  const more = rows.length > opts.limit;
  return {
    items,
    nextCursor: more && last !== undefined ? encodeCursor(opts.keyOf(last), opts.idOf(last)) : null,
  };
}
