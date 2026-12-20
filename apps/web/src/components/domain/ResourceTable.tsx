'use client';

import type { ResourceDto } from '@cloudforge/contracts';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { Timestamp } from '../ui/timestamp';
import { deriveLabel } from './StatusBadge';

/** The resources CloudForge tracks for an environment, with the status as text. Orphaned and unknown ones are called out. */
export function ResourceTable({ resources }: { resources: ResourceDto[] }) {
  const byAddress = (a: ResourceDto, b: ResourceDto) =>
    a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
  return (
    <Table caption="Resources of this environment">
      <TableHead>
        <Th>Address</Th>
        <Th>Type</Th>
        <Th>Component</Th>
        <Th>Status</Th>
        <Th>Provider ID</Th>
        <Th>Last observed</Th>
      </TableHead>
      <tbody>
        {[...resources].sort(byAddress).map((r) => (
          <Tr key={r.address}>
            <th scope="row" className="px-3 py-2 text-left font-mono text-sm font-medium">
              {r.address}
            </th>
            <Td>{r.resourceType}</Td>
            <Td>{r.component ?? 'Environment'}</Td>
            <Td
              className={
                r.status === 'orphaned' || r.status === 'unknown' ? 'font-semibold text-warning' : ''
              }
            >
              {deriveLabel(r.status)}
            </Td>
            <Td className="font-mono text-sm">{r.providerId ?? '—'}</Td>
            <Td>{r.lastObservedAt === null ? 'Never' : <Timestamp value={r.lastObservedAt} />}</Td>
          </Tr>
        ))}
      </tbody>
    </Table>
  );
}
