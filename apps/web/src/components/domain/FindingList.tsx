import type { Evidence, Finding } from '@cloudforge/contracts';
import { CircleAlert, Info, TriangleAlert } from 'lucide-react';
import { Badge } from '../ui/badge';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';

const SEVERITY = {
  error: { label: 'Error', variant: 'danger', Icon: CircleAlert },
  warning: { label: 'Warning', variant: 'warning', Icon: TriangleAlert },
  info: { label: 'Info', variant: 'info', Icon: Info },
} as const;

/** Analyzer findings with their severity as icon plus text. */
export function FindingList({ findings }: { findings: readonly Finding[] }) {
  if (findings.length === 0) return <p className="text-text-muted">No findings.</p>;
  return (
    <ul className="flex flex-col gap-2">
      {findings.map((finding, index) => {
        const { label, variant, Icon } = SEVERITY[finding.severity];
        return (
          <li
            key={`${finding.code}-${String(index)}`}
            className="flex flex-wrap items-start gap-2 rounded-md border border-border p-2"
          >
            <Badge variant={variant}>
              <Icon aria-hidden="true" className="size-3" />
              {label}
            </Badge>
            <code className="font-mono text-sm">{finding.code}</code>
            <span className="min-w-0 flex-1">{finding.message}</span>
            {finding.file === undefined ? null : (
              <span className="font-mono text-sm text-text-muted">
                {finding.file}
                {finding.pointer === undefined ? '' : ` ${finding.pointer}`}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The evidence behind the facts: `E1 file:line note`. */
export function EvidenceList({ evidence }: { evidence: readonly Evidence[] }) {
  if (evidence.length === 0) return <p className="text-text-muted">No evidence recorded.</p>;
  return (
    <Table caption="Evidence">
      <TableHead>
        <Th>ID</Th>
        <Th>Location</Th>
        <Th>Note</Th>
      </TableHead>
      <tbody>
        {evidence.map((item) => (
          <Tr key={item.id}>
            <Td className="font-mono">{item.id}</Td>
            <Td className="font-mono text-sm">
              {item.file}
              {item.line === null ? '' : `:${String(item.line)}`}
              {item.pointer === null ? '' : ` ${item.pointer}`}
            </Td>
            <Td>{item.note}</Td>
          </Tr>
        ))}
      </tbody>
    </Table>
  );
}
