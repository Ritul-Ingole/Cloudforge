import { encodeCursor } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { paginate } from '../src/http/paginate.js';

type Row = { id: string; at: string };

const ids = Array.from({ length: 5 }, () => newId());
const rows: Row[] = ids.map((id, i) => ({ id, at: `2027-01-05T10:00:0${String(i)}.000Z` }));

/** A fake source ordered by `at` ascending that honors the cursor. */
function source(all: Row[]) {
  const calls: { after: { k: string | number; id: string } | null; take: number }[] = [];
  return {
    calls,
    fetch: (after: { k: string | number; id: string } | null, take: number): Promise<Row[]> => {
      calls.push({ after, take });
      const start = after === null ? 0 : all.findIndex((r) => r.id === after.id) + 1;
      return Promise.resolve(all.slice(start, start + take));
    },
  };
}

const base = {
  sort: { field: 'at', dir: 'asc' as const },
  keyKind: 'iso-date' as const,
  keyOf: (r: Row) => r.at,
  idOf: (r: Row) => r.id,
};

describe('paginate', () => {
  it('asks for limit + 1 rows and returns limit items with a cursor of the last item', async () => {
    const src = source(rows);
    const page = await paginate({ ...base, limit: 2, fetch: src.fetch });
    expect(src.calls).toEqual([{ after: null, take: 3 }]);
    expect(page.items.map((r) => r.id)).toEqual(ids.slice(0, 2));
    expect(page.nextCursor).toBe(encodeCursor(rows[1]?.at ?? '', rows[1]?.id ?? ''));
  });

  it('walks every page without gaps or repeats and ends with a null cursor', async () => {
    const src = source(rows);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await paginate({ ...base, limit: 2, cursor, fetch: src.fetch });
      seen.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor !== undefined);
    expect(seen).toEqual(ids);
    expect(pages).toBe(3);
  });

  it('returns a null cursor when exactly limit rows remain', async () => {
    const page = await paginate({ ...base, limit: 5, fetch: source(rows).fetch });
    expect(page.items).toHaveLength(5);
    expect(page.nextCursor).toBeNull();
  });

  it('returns an empty page without a cursor', async () => {
    expect(await paginate({ ...base, limit: 5, fetch: source([]).fetch })).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('passes the decoded cursor position to fetch', async () => {
    const src = source(rows);
    const cursor = encodeCursor(rows[1]?.at ?? '', rows[1]?.id ?? '');
    const page = await paginate({ ...base, limit: 2, cursor, fetch: src.fetch });
    expect(src.calls[0]?.after).toEqual({ k: rows[1]?.at, id: rows[1]?.id });
    expect(page.items.map((r) => r.id)).toEqual(ids.slice(2, 4));
  });

  const id = newId();
  const bad: [string, string][] = [
    ['not base64url', '!!!'],
    ['not JSON', Buffer.from('nope').toString('base64url')],
    ['an extra key', Buffer.from(JSON.stringify({ k: rows[0]?.at, id, x: 1 })).toString('base64url')],
    ['a missing id', Buffer.from(JSON.stringify({ k: rows[0]?.at })).toString('base64url')],
    ['an id that is not a UUID', encodeCursor(rows[0]?.at ?? '', 'not-a-uuid')],
    ['a key that is not a date', encodeCursor('hello', id)],
    ['a date without milliseconds', encodeCursor('2027-01-05T10:00:00Z', id)],
    ['an impossible date', encodeCursor('2027-02-31T10:00:00.000Z', id)],
    ['a number key for a date sort', encodeCursor(5, id)],
    ['more than 512 characters', `${encodeCursor(rows[0]?.at ?? '', id)}${'A'.repeat(520)}`],
  ];
  it.each(bad)('rejects a cursor with %s as VALIDATION_FAILED', async (_name, cursor) => {
    const src = source(rows);
    await expect(paginate({ ...base, limit: 2, cursor, fetch: src.fetch })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [expect.objectContaining({ path: '/cursor' })],
    });
    expect(src.calls).toHaveLength(0);
  });

  it('checks the key kind of the list: a numeric sort needs a number key', async () => {
    const numeric = { ...base, keyKind: 'number' as const };
    await expect(
      paginate({ ...numeric, limit: 2, cursor: encodeCursor('x', id), fetch: source(rows).fetch }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      paginate({ ...numeric, limit: 2, cursor: encodeCursor(7, id), fetch: source(rows).fetch }),
    ).resolves.toBeDefined();
  });
});
