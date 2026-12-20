'use client';

import { Table, TableHead, Td, Th, Tr } from '../ui/Table';

type Obj = Record<string, unknown>;
const text = (v: unknown, fallback: string) => (typeof v === 'string' ? v : fallback);
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const COUNT_KEYS = ['create', 'update', 'replace', 'delete', 'noop'] as const;
const LABEL: Record<(typeof COUNT_KEYS)[number], string> = {
  create: 'to create',
  update: 'to update',
  replace: 'to replace',
  delete: 'to delete',
  noop: 'unchanged',
};

/**
 * What the execution plan will do: counts per action, the change per address, and whether the plan conforms to the
 * compiled plan (nothing unexpected, missing or incompatible). Fields the server did not send are left out.
 */
export function ChangeSummary({ summary, conformance }: { summary: Obj; conformance: Obj }) {
  const counts = isObj(summary.counts) ? summary.counts : {};
  const changes = (Array.isArray(summary.changes) ? summary.changes : []).flatMap((c: unknown) => {
    if (!isObj(c) || typeof c.address !== 'string') return [];
    return [{ address: c.address, actions: typeof c.actions === 'string' ? c.actions : '' }];
  });
  const unexpected = (Array.isArray(conformance.unexpected) ? conformance.unexpected : []).flatMap(
    (u: unknown) =>
      isObj(u) && typeof u.address === 'string'
        ? [`${u.address} (${typeof u.actions === 'string' ? u.actions : 'unknown'})`]
        : [],
  );
  const missing = (Array.isArray(conformance.missing) ? conformance.missing : []).filter(
    (m: unknown): m is string => typeof m === 'string',
  );
  const incompatible = (Array.isArray(conformance.incompatible) ? conformance.incompatible : []).flatMap(
    (i: unknown) =>
      isObj(i) && typeof i.address === 'string'
        ? [`${i.address}: expected ${text(i.expected, '?')}, actual ${text(i.actual, '?')}`]
        : [],
  );
  const conforming = conformance.conforming === true;
  const known = conformance.conforming === true || conformance.conforming === false;
  return (
    <div className="flex flex-col gap-3">
      <ul aria-label="Change counts" className="flex flex-wrap gap-x-6 gap-y-1">
        {COUNT_KEYS.map((key) => (
          <li key={key}>
            <span className="font-semibold">
              {typeof counts[key] === 'number' ? String(counts[key]) : '?'}
            </span>{' '}
            {LABEL[key]}
          </li>
        ))}
      </ul>
      {changes.length === 0 ? (
        <p className="text-text-muted">No per-resource changes are listed.</p>
      ) : (
        <Table caption="Changes per resource address">
          <TableHead>
            <Th>Address</Th>
            <Th>Action</Th>
          </TableHead>
          <tbody>
            {changes.map((c) => (
              <Tr key={c.address}>
                <th scope="row" className="px-3 py-2 text-left font-mono text-sm font-medium">
                  {c.address}
                </th>
                <Td>{c.actions}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      )}
      <div>
        <h3 className="font-semibold">Conformance</h3>
        {!known ? (
          <p className="text-text-muted">The conformance result is not available.</p>
        ) : conforming ? (
          <p>The execution plan matches the compiled plan.</p>
        ) : (
          <ul className="list-disc pl-5 text-danger">
            {unexpected.map((u) => (
              <li key={`u-${u}`}>Unexpected change: {u}</li>
            ))}
            {missing.map((m) => (
              <li key={`m-${m}`}>Missing: {m}</li>
            ))}
            {incompatible.map((i) => (
              <li key={`i-${i}`}>Incompatible: {i}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
