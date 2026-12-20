'use client';

import { Graph, layout } from '@dagrejs/dagre';
import { Handle, MarkerType, Position, ReactFlow } from '@xyflow/react';
import type { Edge, Node, NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useTheme } from 'next-themes';
import { useMemo } from 'react';
import { NODE_HEIGHT, NODE_WIDTH, compareCodePoints } from '../../lib/graph-layout';
import type { GraphEdgeData, GraphNodeData, PlanResource } from '../../lib/plan-document';
import { cn } from '../ui/cn';
import { Table, TableHead, Td, Th, Tr } from '../ui/Table';

type PlanNodeData = { node: GraphNodeData } & Record<string, unknown>;
type PlanNode = Node<PlanNodeData, 'component'>;

const RANK_SEPARATION = 100;
const NODE_SEPARATION = 40;
const MARGIN = 24;

const typeLabel = (type: GraphNodeData['type']) =>
  type === 'postgres' ? 'Postgres database' : 'Container service';
const edgeId = (e: Pick<GraphEdgeData, 'from' | 'to'>) => `${e.from}->${e.to}`;
const viaText = (e: GraphEdgeData) => e.vias.join(', ');

/** One component. Public components have a thick solid accent border, internal ones a dashed border. */
function PlanNodeView({ data }: NodeProps<PlanNode>) {
  const { node } = data;
  return (
    <div
      className={cn(
        'flex h-full w-full flex-col justify-center gap-1 rounded-md bg-surface px-3 text-text',
        node.expose === 'public'
          ? 'border-[3px] border-solid border-accent'
          : 'border-2 border-dashed border-border',
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="!opacity-0" />
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-semibold">{node.label}</span>
        <span className="rounded border border-border px-1 text-xs">
          {node.type === 'postgres' ? 'Postgres' : 'Service'}
        </span>
      </div>
      <div className="text-xs text-text-muted">
        {node.expose === 'public' ? 'Public' : 'Internal'}
        {node.port === null ? '' : ` · port ${String(node.port)}`}
        {node.size === '' ? '' : ` · size ${node.size}`}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} className="!opacity-0" />
    </div>
  );
}

const NODE_TYPES = { component: PlanNodeView };

/**
 * The React Flow nodes and edges of a plan graph (dagre, left to right: a component depends on the ones to its
 * right). Pure: ids are sorted by code point, every node has the same fixed size and the positions are integers,
 * so the same graph always gives the same drawing. Edge labels are the `vias` joined with a comma.
 */
export function buildPlanFlow(graph: { nodes: GraphNodeData[]; edges: GraphEdgeData[] }): {
  nodes: PlanNode[];
  edges: Edge[];
  height: number;
} {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const ids = [...byId.keys()].sort(compareCodePoints);
  const edges = graph.edges
    .filter((e) => byId.has(e.from) && byId.has(e.to))
    .sort((a, b) => compareCodePoints(edgeId(a), edgeId(b)));

  const g = new Graph({ multigraph: true });
  g.setGraph({
    rankdir: 'LR',
    ranksep: RANK_SEPARATION,
    nodesep: NODE_SEPARATION,
    marginx: MARGIN,
    marginy: MARGIN,
  });
  g.setDefaultEdgeLabel(() => ({}));
  for (const id of ids) g.setNode(id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const e of edges) g.setEdge(e.from, e.to, {}, edgeId(e));
  layout(g);

  let bottom = 0;
  const nodes: PlanNode[] = ids.flatMap((id) => {
    const node = byId.get(id);
    if (node === undefined) return [];
    // dagre types node labels as `any`; after `layout` every node has a center point.
    const at = g.node(id) as { x: number; y: number };
    const x = Math.round(at.x - NODE_WIDTH / 2);
    const y = Math.round(at.y - NODE_HEIGHT / 2);
    bottom = Math.max(bottom, y + NODE_HEIGHT);
    return [
      {
        id,
        type: 'component' as const,
        position: { x, y },
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        data: { node },
        draggable: false,
        connectable: false,
        focusable: true,
        ariaLabel: `${node.label}, ${typeLabel(node.type)}, ${node.expose === 'public' ? 'public' : 'internal'}`,
      },
    ];
  });
  const flowEdges: Edge[] = edges.map((e) => ({
    id: edgeId(e),
    source: e.from,
    target: e.to,
    type: 'smoothstep',
    focusable: true,
    ...(e.vias.length === 0 ? {} : { label: viaText(e) }),
    markerEnd: { type: MarkerType.ArrowClosed },
    style: { strokeWidth: 1.5 },
    ariaLabel: `${e.from} depends on ${e.to}${e.vias.length === 0 ? '' : ` through ${viaText(e)}`}`,
  }));
  return { nodes, edges: flowEdges, height: bottom + MARGIN };
}

function GraphTables({ graph }: { graph: { nodes: GraphNodeData[]; edges: GraphEdgeData[] } }) {
  const nodes = [...graph.nodes].sort((a, b) => compareCodePoints(a.id, b.id));
  const edges = [...graph.edges].sort((a, b) => compareCodePoints(edgeId(a), edgeId(b)));
  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-md font-semibold">Table view of the graph</h3>
      <Table caption="Components in the plan graph">
        <TableHead>
          <Th>Component</Th>
          <Th>Type</Th>
          <Th>Exposure</Th>
          <Th>Size</Th>
          <Th>Port</Th>
        </TableHead>
        <tbody>
          {nodes.map((n) => (
            <Tr key={n.id}>
              <th scope="row" className="px-3 py-2 text-left font-medium">
                {n.label}
              </th>
              <Td>{typeLabel(n.type)}</Td>
              <Td>{n.expose === 'public' ? 'Public' : 'Internal'}</Td>
              <Td>{n.size === '' ? 'Not available' : n.size}</Td>
              <Td>{n.port ?? 'None'}</Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      <Table caption="Dependencies between components in the plan graph">
        <TableHead>
          <Th>From</Th>
          <Th>To</Th>
          <Th>Kind</Th>
          <Th>Variables</Th>
        </TableHead>
        <tbody>
          {edges.length === 0 ? (
            <Tr>
              <Td colSpan={4} className="text-text-muted">
                No dependencies.
              </Td>
            </Tr>
          ) : (
            edges.map((e) => (
              <Tr key={edgeId(e)}>
                <th scope="row" className="px-3 py-2 text-left font-medium">
                  {e.from}
                </th>
                <Td>{e.to}</Td>
                <Td>{e.kinds.length === 0 ? 'Depends on' : e.kinds.join(', ')}</Td>
                <Td>{e.vias.length === 0 ? 'None' : viaText(e)}</Td>
              </Tr>
            ))
          )}
        </tbody>
      </Table>
    </div>
  );
}

/**
 * The component graph of a plan (React Flow, dagre left to right). Focusable nodes have a spoken label, edges are
 * labelled with the variables that connect the components, and the same facts are listed in tables below the
 * drawing. There is no animation, and the React Flow attribution stays.
 *
 * @see docs/specs/COMPILER.md#10-graph-visualization-contract
 */
export function PlanGraph({ graph }: { graph: { nodes: GraphNodeData[]; edges: GraphEdgeData[] } | null }) {
  const { resolvedTheme } = useTheme();
  const flow = useMemo(() => (graph === null ? null : buildPlanFlow(graph)), [graph]);
  if (graph === null || flow === null)
    return <p className="text-text-muted">The graph is not available for this plan.</p>;
  return (
    <section aria-label="Plan graph" className="flex flex-col gap-3">
      <div
        className="w-full rounded-md border border-border motion-reduce:[&_*]:!transition-none"
        style={{ height: Math.min(Math.max(flow.height + 16, 240), 520) }}
      >
        <ReactFlow
          nodes={flow.nodes}
          edges={flow.edges}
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
      <ul aria-label="Legend" className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-text-muted">
        <li>Thick solid border: public component. Dashed border: internal component</li>
        <li>Arrow: the component on the left depends on the one on the right</li>
        <li>Edge label: the variables that connect them</li>
      </ul>
      <GraphTables graph={graph} />
    </section>
  );
}

/** The resources of the selected plan, grouped by module instance (one group per component, plus the environment). */
export function PlanResources({ resources }: { resources: PlanResource[] }) {
  if (resources.length === 0)
    return <p className="text-text-muted">No resources are listed for this plan.</p>;
  const groups = new Map<string, PlanResource[]>();
  for (const r of resources) groups.set(r.moduleInstance, [...(groups.get(r.moduleInstance) ?? []), r]);
  return (
    <div className="flex flex-col gap-4">
      {[...groups.keys()].sort(compareCodePoints).map((instance) => (
        <section key={instance} aria-label={`Resources of ${instance}`}>
          <h3 className="mb-1 font-semibold">
            Module <code className="font-mono">{instance === '' ? 'unnamed' : instance}</code>
          </h3>
          <Table caption={`Resources of module ${instance}`}>
            <TableHead>
              <Th>Address</Th>
              <Th>Type</Th>
              <Th>Component</Th>
              <Th>Expected action</Th>
            </TableHead>
            <tbody>
              {[...(groups.get(instance) ?? [])]
                .sort((a, b) => compareCodePoints(a.address, b.address))
                .map((r) => (
                  <Tr key={r.address}>
                    <th scope="row" className="px-3 py-2 text-left font-mono text-sm font-medium">
                      {r.address}
                    </th>
                    <Td>{r.type}</Td>
                    <Td>{r.component ?? 'Environment'}</Td>
                    <Td>{r.expectedAction}</Td>
                  </Tr>
                ))}
            </tbody>
          </Table>
        </section>
      ))}
    </div>
  );
}
