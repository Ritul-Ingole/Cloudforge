import { describe, expect, it } from 'vitest';
import { NO_FILTERS, parseFilters, serializeFilters, toListQuery } from '../src/lib/environment-filters';

const ID_A = '0193f6a2-0000-7000-8000-000000000001';
const ID_B = '0193f6a2-0000-7000-8000-000000000002';

describe('environment filters in the URL query', () => {
  it('serializes nothing for no filters', () => {
    expect(serializeFilters(NO_FILTERS)).toBe('');
    expect(parseFilters(new URLSearchParams(''))).toEqual(NO_FILTERS);
  });

  it('round-trips every filter, with statuses sorted by code point', () => {
    const filters = {
      status: ['ready' as const, 'failed' as const],
      projectId: ID_A,
      targetId: ID_B,
      q: 'notes',
      includeDeleted: true,
    };
    const query = serializeFilters(filters);
    expect(query).toBe(
      `?status=failed&status=ready&projectId=${ID_A}&targetId=${ID_B}&q=notes&includeDeleted=true`,
    );
    expect(parseFilters(new URLSearchParams(query))).toEqual({ ...filters, status: ['failed', 'ready'] });
  });

  it('gives equal URLs for the same filters whatever the order they were set in', () => {
    const a = serializeFilters({ ...NO_FILTERS, status: ['ready', 'degraded'] });
    const b = serializeFilters({ ...NO_FILTERS, status: ['degraded', 'ready'] });
    expect(a).toBe(b);
  });

  it('drops unknown statuses, repeated statuses, malformed ids and over-long search text', () => {
    const parsed = parseFilters(
      new URLSearchParams(
        `status=ready&status=ready&status=melting&projectId=nope&targetId=${ID_A}&q=${'x'.repeat(50)}&includeDeleted=yes`,
      ),
    );
    expect(parsed.status).toEqual(['ready']);
    expect(parsed.projectId).toBeNull();
    expect(parsed.targetId).toBe(ID_A);
    expect(parsed.q).toHaveLength(32);
    expect(parsed.includeDeleted).toBe(false);
  });

  it('escapes search text', () => {
    const query = serializeFilters({ ...NO_FILTERS, q: 'a&b=c d' });
    expect(query).toBe('?q=a%26b%3Dc+d');
    expect(parseFilters(new URLSearchParams(query)).q).toBe('a&b=c d');
  });

  it('builds the listEnvironments query without empty filters', () => {
    expect(toListQuery(NO_FILTERS)).toEqual({});
    expect(toListQuery({ ...NO_FILTERS, status: ['ready'], q: 'n', includeDeleted: true })).toEqual({
      status: ['ready'],
      q: 'n',
      includeDeleted: true,
    });
  });
});
