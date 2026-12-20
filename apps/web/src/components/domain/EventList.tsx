'use client';

import type { EventEnvelope } from '@cloudforge/contracts';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { Timestamp } from '../ui/timestamp';

const PRIMITIVE_KEYS_TO_SKIP = new Set([
  'environmentId',
  'projectId',
  'planId',
  'approvalId',
  'operationId',
  'analysisId',
  'repositoryId',
]);

/** One line for the data of an event: "from → to" for a status change, otherwise short `key: value` pairs. Never raw JSON. */
export function summarizeEvent(event: Pick<EventEnvelope, 'type' | 'data'>): string {
  const data =
    typeof event.data === 'object' && event.data !== null && !Array.isArray(event.data)
      ? (event.data as Record<string, unknown>)
      : {};
  if (typeof data.from === 'string' && typeof data.to === 'string') {
    const reason = typeof data.reason === 'string' ? ` (${data.reason})` : '';
    return `${data.from} → ${data.to}${reason}`;
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (PRIMITIVE_KEYS_TO_SKIP.has(key)) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}: ${String(value)}`);
    }
  }
  return parts.length === 0 ? '—' : parts.join(', ');
}

/** Domain events of an environment, newest first: type, time and a one-line summary. */
export function EventList({ events }: { events: EventEnvelope[] }) {
  const sorted = [...events].sort((a, b) => b.sequence - a.sequence);
  return (
    <Table caption="Events of this environment">
      <TableHead>
        <Th>Event</Th>
        <Th>Time</Th>
        <Th>Details</Th>
      </TableHead>
      <tbody>
        {sorted.map((event) => (
          <Tr key={event.id}>
            <th scope="row" className="px-3 py-2 text-left font-mono text-sm font-medium">
              {event.type}
            </th>
            <Td>
              <Timestamp value={event.occurredAt} />
            </Td>
            <Td>{summarizeEvent(event)}</Td>
          </Tr>
        ))}
      </tbody>
    </Table>
  );
}
