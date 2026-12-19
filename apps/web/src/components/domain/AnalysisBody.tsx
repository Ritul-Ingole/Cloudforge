'use client';

import type { AnalysisDto, AnalysisResult } from '@cloudforge/contracts';
import Link from 'next/link';
import { Banner } from '../ui/banner';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { AnalysisGraph } from './AnalysisGraph';
import { ConfidenceChip } from './ConfidenceChip';
import { FindingList } from './FindingList';
import { StatusBadge } from './StatusBadge';

function ComponentsTable({ result }: { result: AnalysisResult }) {
  if (result.components.length === 0) return <p className="text-text-muted">No components were detected.</p>;
  return (
    <Table caption="Detected components">
      <TableHead>
        <Th>Component</Th>
        <Th>Type</Th>
        <Th>Exposure</Th>
        <Th>Port</Th>
        <Th>Confidence</Th>
        <Th>Evidence</Th>
      </TableHead>
      <tbody>
        {result.components.map((component) => (
          <Tr key={component.name}>
            <th scope="row" className="px-3 py-2 text-left font-medium">
              {component.name}
            </th>
            <Td>{component.type === 'postgres' ? 'Postgres database' : 'Container service'}</Td>
            <Td>{component.expose === 'public' ? 'Public' : 'Internal'}</Td>
            <Td>{component.port ?? 'None'}</Td>
            <Td>
              <ConfidenceChip confidence={component.confidence} />
            </Td>
            <Td className="font-mono text-sm">{component.evidence.join(', ') || 'None'}</Td>
          </Tr>
        ))}
      </tbody>
    </Table>
  );
}

/** The result of an analysis: graph, components, findings and suggestions (also shown on S-08). */
export function AnalysisBody({ analysis, slug }: { analysis: AnalysisDto; slug: string }) {
  if (analysis.status === 'queued' || analysis.status === 'running') {
    return (
      <p role="status" className="flex items-center gap-2">
        The analysis is in progress. <StatusBadge kind="analysis" status={analysis.status} />
      </p>
    );
  }
  if (analysis.status === 'failed' || analysis.result === null) {
    return (
      <Banner variant="danger" title="The analysis failed">
        <p>
          Error code: <code className="font-mono">{analysis.errorCode ?? 'UNKNOWN'}</code>
        </p>
        {analysis.operationId === null ? null : (
          <p>
            <Link className="underline" href={`/o/${slug}/operations/${analysis.operationId}`}>
              View the operation
            </Link>
          </p>
        )}
      </Banner>
    );
  }
  const { result } = analysis;
  return (
    <div className="flex flex-col gap-6">
      {result.status === 'unsupported' ? (
        <Banner variant="warning" title="This repository layout is not supported yet">
          <p>Add a cloudforge.yaml manifest to describe the components, then analyze again.</p>
        </Banner>
      ) : (
        <>
          <AnalysisGraph result={result} />
          <ComponentsTable result={result} />
        </>
      )}
      <section aria-labelledby="findings-heading" className="flex flex-col gap-2">
        <h3 id="findings-heading" className="text-md font-semibold">
          Findings
        </h3>
        <FindingList findings={result.findings} />
      </section>
      {result.suggestions.length === 0 ? null : (
        <section aria-labelledby="suggestions-heading" className="flex flex-col gap-2">
          <h3 id="suggestions-heading" className="text-md font-semibold">
            Suggestions
          </h3>
          <ul className="list-disc pl-5">
            {result.suggestions.map((s) => (
              <li key={`${s.code}-${s.component ?? ''}`}>
                {s.message}
                {s.component === undefined ? null : <span className="text-text-muted"> ({s.component})</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
