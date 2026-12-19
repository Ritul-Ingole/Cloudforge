import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LineDiff, diffLines } from '../src/components/domain/LineDiff';

const kinds = (a: string, b: string) => diffLines(a, b).map((r) => `${r.kind[0] ?? ''}:${r.text}`);

describe('diffLines', () => {
  it('handles empty inputs', () => {
    expect(diffLines('', '')).toEqual([]);
    expect(kinds('', 'a\nb\n')).toEqual(['a:a', 'a:b']);
    expect(kinds('a\nb\n', '')).toEqual(['r:a', 'r:b']);
  });

  it('shows identical texts as unchanged rows only', () => {
    expect(kinds('a\nb\nc\n', 'a\nb\nc\n')).toEqual(['s:a', 's:b', 's:c']);
  });

  it('finds an inserted and a deleted line', () => {
    expect(kinds('a\nc\n', 'a\nb\nc\n')).toEqual(['s:a', 'a:b', 's:c']);
    expect(kinds('a\nb\nc\n', 'a\nc\n')).toEqual(['s:a', 'r:b', 's:c']);
  });

  it('shows a replaced line as one removal and one addition', () => {
    expect(kinds('a\nhours: 4\nc\n', 'a\nhours: 8\nc\n')).toEqual(['s:a', 'r:hours: 4', 'a:hours: 8', 's:c']);
  });

  it('keeps the common lines of an interleaved change (LCS, not just prefix and suffix)', () => {
    expect(kinds('a\nx\nb\ny\nc\n', 'a\nb\nz\nc\n')).toEqual(['s:a', 'r:x', 's:b', 'r:y', 'a:z', 's:c']);
  });

  it('ignores the difference between CRLF and LF', () => {
    expect(kinds('a\r\nb\r\n', 'a\nb\n')).toEqual(['s:a', 's:b']);
    expect(kinds('a\r\nb\r\n', 'a\nB\n')).toEqual(['s:a', 'r:b', 'a:B']);
  });

  it('falls back to one removal and one addition for a huge middle part', () => {
    const a = Array.from({ length: 2500 }, (_, i) => `a${String(i)}`).join('\n');
    const b = Array.from({ length: 2500 }, (_, i) => `b${String(i)}`).join('\n');
    const rows = diffLines(a, b);
    expect(rows.filter((r) => r.kind === 'removed')).toHaveLength(2500);
    expect(rows.filter((r) => r.kind === 'added')).toHaveLength(2500);
  });
});

describe('LineDiff', () => {
  it('puts the latest revision on the left, the user text on the right, and names each change', () => {
    render(
      <LineDiff
        latest={'a\nhours: 4\n'}
        mine={'a\nhours: 8\n'}
        latestLabel="Latest (r4)"
        mineLabel="Your text"
      />,
    );
    const table = screen.getByRole('table', { name: /Latest \(r4\) and Your text: 2 changed lines/ });
    expect(within(table).getByRole('columnheader', { name: 'Latest (r4)' })).toBeTruthy();
    const rows = within(table).getAllByRole('row');
    const removed = rows.find((r) => r.getAttribute('data-kind') === 'removed');
    const added = rows.find((r) => r.getAttribute('data-kind') === 'added');
    const removedCells = within(removed as HTMLElement).getAllByRole('cell');
    expect(removedCells[0]?.textContent).toContain('only in the latest revision: hours: 4');
    expect(removedCells[1]?.textContent).toBe('');
    const addedCells = within(added as HTMLElement).getAllByRole('cell');
    expect(addedCells[1]?.textContent).toContain('only in your text: hours: 8');
  });
});
