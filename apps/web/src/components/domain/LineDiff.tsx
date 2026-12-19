'use client';

export type DiffRow = { kind: 'same' | 'removed' | 'added'; text: string };

/** Above this many cells the table is not built; the middle part is shown as one removal and one addition. */
const MAX_CELLS = 4_000_000;

function toLines(text: string): string[] {
  return text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
}

/**
 * Line diff: the common prefix and suffix are trimmed, then a longest common subsequence over the
 * remaining lines decides what was kept. Line endings (CRLF or LF) do not count as a difference.
 * `removed` rows exist only in `from`, `added` rows only in `to`.
 */
export function diffLines(from: string, to: string): DiffRow[] {
  const a = toLines(from);
  const b = toLines(to);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const rows: DiffRow[] = a.slice(0, start).map((text) => ({ kind: 'same', text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const rows2 = lcsRows(midA, midB);
  rows.push(...rows2);
  rows.push(...a.slice(endA).map((text): DiffRow => ({ kind: 'same', text })));
  return rows;
}

function lcsRows(a: string[], b: string[]): DiffRow[] {
  const removed = (lines: string[]): DiffRow[] => lines.map((text) => ({ kind: 'removed', text }));
  const added = (lines: string[]): DiffRow[] => lines.map((text) => ({ kind: 'added', text }));
  if (a.length === 0) return added(b);
  if (b.length === 0) return removed(a);
  if (a.length * b.length > MAX_CELLS) return [...removed(a), ...added(b)];
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const down = table[(i + 1) * width + j] ?? 0;
      const right = table[i * width + j + 1] ?? 0;
      table[i * width + j] =
        a[i] === b[j] ? (table[(i + 1) * width + j + 1] ?? 0) + 1 : Math.max(down, right);
    }
  }
  const out: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] ?? '' });
      i += 1;
      j += 1;
    } else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) {
      out.push({ kind: 'removed', text: a[i] ?? '' });
      i += 1;
    } else {
      out.push({ kind: 'added', text: b[j] ?? '' });
      j += 1;
    }
  }
  return [...out, ...removed(a.slice(i)), ...added(b.slice(j))];
}

const MARK = { same: ' ', removed: '-', added: '+' } as const;
const LABEL = {
  same: 'unchanged',
  removed: 'only in the latest revision',
  added: 'only in your text',
} as const;

/**
 * Side by side: the latest revision on the left, the user's text on the right. Each changed row says
 * so in words (not only by color) for screen readers.
 */
export function LineDiff({
  latest,
  mine,
  latestLabel,
  mineLabel,
}: {
  latest: string;
  mine: string;
  latestLabel: string;
  mineLabel: string;
}) {
  const rows = diffLines(latest, mine);
  const changed = rows.filter((row) => row.kind !== 'same').length;
  return (
    <div className="max-h-80 overflow-auto rounded-md border border-border font-mono text-sm">
      <table className="w-full table-fixed border-collapse">
        <caption className="sr-only">
          Differences between {latestLabel} and {mineLabel}: {String(changed)} changed lines
        </caption>
        <thead className="sticky top-0 bg-surface-2 text-left">
          <tr>
            <th scope="col" className="w-1/2 px-2 py-1 font-semibold">
              {latestLabel}
            </th>
            <th scope="col" className="w-1/2 px-2 py-1 font-semibold">
              {mineLabel}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} data-kind={row.kind} className={row.kind === 'same' ? '' : 'bg-surface-2'}>
              <td className="whitespace-pre-wrap break-all px-2 align-top">
                {row.kind === 'added' ? null : (
                  <>
                    <span aria-hidden="true">{MARK[row.kind]} </span>
                    {row.kind === 'same' ? null : <span className="sr-only">{LABEL[row.kind]}: </span>}
                    {row.text}
                  </>
                )}
              </td>
              <td className="whitespace-pre-wrap break-all px-2 align-top">
                {row.kind === 'removed' ? null : (
                  <>
                    <span aria-hidden="true">{MARK[row.kind]} </span>
                    {row.kind === 'same' ? null : <span className="sr-only">{LABEL[row.kind]}: </span>}
                    {row.text}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
