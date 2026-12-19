'use client';

import type { AnalysisComponent, AnalysisEdge, AnalysisResult } from '@cloudforge/contracts';
import { Handle, MarkerType, Position, ReactFlow } from '@xyflow/react';
import type { Edge, Node, NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useTheme } from 'next-themes';
import { useMemo } from 'react';
import { layoutAnalysis } from '../../lib/graph-layout';
import { cn } from '../ui/cn';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';
import { ConfidenceChip, confidenceLabel } from './ConfidenceChip';

type ComponentNodeData = { component: AnalysisComponent } & Record<string, unknown>;
type ComponentNode = Node<ComponentNodeData, 'component'>;

const PROVENANCE: Record<AnalysisEdge['provenance'], { label: string; dash: string | undefined }> = {
  manifest: { label: 'Manifest', dash: undefined },
  'compose.depends_on': { label: 'Compose depends_on', dash: undefined },
  'inferred.env_host': { label: 'Inferred from an env host', dash: '8 5' },
  override: { label: 'Override', dash: '2 5' },
};

export function provenanceLabel(provenance: AnalysisEdge['provenance']): string {
  return PROVENANCE[provenance].label;
}

const KIND_LABEL: Record<AnalysisEdge['kind'], string> = {
  dependsOn: 'Depends on',
  reference: 'References',
};

/** One component. The size comes from the layout, so the node never needs measuring. */
function ComponentNodeView({ data }: NodeProps<ComponentNode>) {
  const { component } = data;
  return (
    <div
      className={cn(
        'flex h-full w-full flex-col justify-center gap-1 rounded-md bg-surface px-3 text-text',
        component.expose === 'public' ? 'border-[3px] border-solid border-accent' : 'border border-border',
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="!opacity-0" />
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-semibold">{component.name}</span>
        <span className="rounded border border-border px-1 text-xs">
          {component.type === 'postgres' ? 'Postgres' : 'Service'}
        </span>
      </div>
      <div className="text-xs text-text-muted">
        {component.expose === 'public' ? 'Public' : 'Internal'}
        {component.port === null ? '' : ` · port ${String(component.port)}`}
      </div>
      <div>
        <ConfidenceChip confidence={component.confidence} />
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} className="!opacity-0" />
    </div>
  );
}

const NODE_TYPES = { component: ComponentNodeView };

function Legend() {
  return (
    <ul aria-label="Legend" className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-text-muted">
      <li>Solid line: declared in a manifest or in compose depends_on</li>
      <li>Dashed line: inferred from an environment variable</li>
      <li>Dotted line: added by an override</li>
      <li>Thick border: public component. Thin border: internal component</li>
    </ul>
  );
}

/** Every node and every edge as text, with provenance and confidence: the accessible alternative to the drawing. */
function GraphTable({ result }: { result: Pick<AnalysisResult, 'components' | 'edges'> }) {
  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-md font-semibold">Table view of the graph</h3>
      <Table caption="Components in the analysis graph">
        <TableHead>
          <Th>Component</Th>
          <Th>Type</Th>
          <Th>Exposure</Th>
          <Th>Port</Th>
          <Th>Confidence</Th>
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
              <Td>{confidenceLabel(component.confidence)}</Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      <Table caption="Dependencies between components in the analysis graph">
        <TableHead>
          <Th>From</Th>
          <Th>To</Th>
          <Th>Kind</Th>
          <Th>Provenance</Th>
          <Th>Confidence</Th>
        </TableHead>
        <tbody>
          {result.edges.length === 0 ? (
            <Tr>
              <Td colSpan={5} className="text-text-muted">
                No dependencies were found.
              </Td>
            </Tr>
          ) : (
            result.edges.map((edge) => (
              <Tr key={`${edge.from}-${edge.to}-${edge.kind}-${edge.provenance}`}>
                <th scope="row" className="px-3 py-2 text-left font-medium">
                  {edge.from}
                </th>
                <Td>{edge.to}</Td>
                <Td>{KIND_LABEL[edge.kind]}</Td>
                <Td>{provenanceLabel(edge.provenance)}</Td>
                <Td>{confidenceLabel(edge.confidence)}</Td>
              </Tr>
            ))
          )}
        </tbody>
      </Table>
    </div>
  );
}

/** The React Flow nodes and edges of an analysis, with the layout applied. Pure, so it is tested without a browser. */
export function buildFlowGraph(result: Pick<AnalysisResult, 'components' | 'edges'>): {
  nodes: ComponentNode[];
  edges: Edge[];
  height: number;
} {
  const placed = layoutAnalysis(result);
  const byName = new Map(result.components.map((c) => [c.name, c]));
  const flowNodes: ComponentNode[] = placed.nodes.flatMap((n) => {
    const component = byName.get(n.id);
    if (component === undefined) return [];
    return [
      {
        id: n.id,
        type: 'component' as const,
        position: { x: n.x, y: n.y },
        width: n.width,
        height: n.height,
        data: { component },
        draggable: false,
        connectable: false,
        focusable: true,
        ariaLabel: `${component.name}, ${component.type === 'postgres' ? 'Postgres database' : 'container service'}, ${confidenceLabel(component.confidence)}`,
      },
    ];
  });
  const confidenceOf = new Map(
    result.edges.map((e) => [`${e.from}->${e.to}:${e.kind}:${e.provenance}`, e.confidence]),
  );
  const flowEdges: Edge[] = placed.edges.map((e) => ({
    id: e.id,
    source: e.from,
    target: e.to,
    type: 'smoothstep',
    focusable: true,
    markerEnd: { type: MarkerType.ArrowClosed },
    style: { strokeWidth: 1.5, strokeDasharray: PROVENANCE[e.provenance].dash },
    ariaLabel: `${e.from} ${e.kind === 'dependsOn' ? 'depends on' : 'references'} ${e.to}, ${PROVENANCE[e.provenance].label}, ${confidenceLabel(confidenceOf.get(e.id) ?? 'low')}`,
  }));
  return { nodes: flowNodes, edges: flowEdges, height: placed.height };
}

/**
 * The component graph of an analysis (React Flow, dagre layout left to right). Edges are styled by provenance
 * (solid manifest and compose, dashed inferred, dotted override) and carry a text legend. Nodes are focusable
 * with a spoken label (name, type, confidence). The same facts are listed in a table below the drawing. There is
 * no animation, and the React Flow attribution stays.
 *
 * @see docs/specs/FRONTEND.md#5-component-inventory
 */
export function AnalysisGraph({ result }: { result: AnalysisResult }) {
  const { resolvedTheme } = useTheme();
  const { nodes, edges, height } = useMemo(() => buildFlowGraph(result), [result]);

  return (
    <section aria-label="Analysis graph" className="flex flex-col gap-3">
      <div
        className="w-full rounded-md border border-border motion-reduce:[&_*]:!transition-none"
        style={{ height: Math.min(Math.max(height + 16, 240), 520) }}
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          colorMode={resolvedTheme === 'dark' ? 'dark' : 'light'}
          fitView
          fitViewOptions={{ duration: 0 }}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          preventScrolling={false}
          zoomOnScroll={false}
          minZoom={0.4}
          maxZoom={1.5}
        />
      </div>
      <Legend />
      <GraphTable result={result} />
    </section>
  );
}
