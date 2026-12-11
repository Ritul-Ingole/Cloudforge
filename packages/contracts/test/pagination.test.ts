import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PageQuerySchema, decodeCursor, encodeCursor, pageSchema } from '../src/pagination.js';

const UUID = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';

describe('cursors', () => {
  it.each<[string | number, string]>([
    ['2027-01-05T10:22:31.123Z', UUID],
    [42, UUID],
    ['', UUID],
    ['name with spaces/and+symbols?=', UUID],
    ['münchen-ünïcode-日本語-🚀', UUID],
  ])('round-trips key %j', (key, id) => {
    expect(decodeCursor(encodeCursor(key, id))).toEqual({ k: key, id });
  });

  it('produces URL-safe output without padding', () => {
    const cursor = encodeCursor('???>>>~~~', UUID);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('decodes the documented shape: base64url of {"k":…,"id":…}', () => {
    const raw = JSON.stringify({ k: 'a', id: UUID });
    const expected = btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    expect(encodeCursor('a', UUID)).toBe(expected);
  });

  it.each([
    ['empty', ''],
    ['not base64url', 'not a cursor!'],
    ['base64url of non-JSON', btoa('hello').replaceAll('=', '')],
    ['JSON with the wrong shape', btoa(JSON.stringify({ x: 1 })).replaceAll('=', '')],
    ['JSON with an extra field', btoa(JSON.stringify({ k: 1, id: UUID, extra: true })).replaceAll('=', '')],
    ['JSON with a non-string id', btoa(JSON.stringify({ k: 1, id: 7 })).replaceAll('=', '')],
    ['JSON with an object key', btoa(JSON.stringify({ k: { a: 1 }, id: UUID })).replaceAll('=', '')],
    ['invalid UTF-8', btoa(String.fromCharCode(0xff, 0xfe)).replaceAll('=', '')],
  ])('returns null for a %s cursor', (_label, cursor) => {
    expect(decodeCursor(cursor)).toBeNull();
  });

  it('returns null when a valid cursor is tampered with', () => {
    const cursor = encodeCursor('abc', UUID);
    expect(decodeCursor(`${cursor.slice(0, 5)}!${cursor.slice(6)}`)).toBeNull();
    expect(decodeCursor(cursor.slice(0, -4))).toBeNull();
  });
});

describe('PageQuerySchema', () => {
  it('defaults the limit to 20', () => {
    expect(PageQuerySchema.parse({})).toEqual({ limit: 20 });
  });

  it('accepts limits from 1 to 100, including numeric strings from query strings', () => {
    expect(PageQuerySchema.parse({ limit: '100', cursor: 'abc' })).toEqual({ limit: 100, cursor: 'abc' });
    expect(PageQuerySchema.parse({ limit: 1 }).limit).toBe(1);
  });

  it.each([
    { limit: 0 },
    { limit: 101 },
    { limit: -5 },
    { limit: '1.5' },
    { limit: 'abc' },
    { cursor: '' },
    { extra: 1 },
  ])('rejects %j', (query) => {
    expect(PageQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe('pageSchema', () => {
  const Page = pageSchema(z.strictObject({ id: z.string() }));

  it('validates items and a nullable next cursor', () => {
    expect(Page.safeParse({ items: [{ id: 'a' }], nextCursor: null }).success).toBe(true);
    expect(Page.safeParse({ items: [], nextCursor: 'abc' }).success).toBe(true);
  });

  it.each([
    ['a missing cursor', { items: [] }],
    ['an invalid item', { items: [{ id: 1 }], nextCursor: null }],
    ['an extra field', { items: [], nextCursor: null, total: 0 }],
  ])('rejects %s', (_label, value) => {
    expect(Page.safeParse(value).success).toBe(false);
  });
});
