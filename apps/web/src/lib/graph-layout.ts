import type { AnalysisComponent, AnalysisEdge } from '@cloudforge/contracts';
import { Graph, layout } from '@dagrejs/dagre';

/** Every node has this size, so the graph renders without measuring and the layout does not depend on text. */
export const NODE_WIDTH = 220;
export const NODE_HEIGHT = 76;
const RANK_SEPARATION = 80;
const NODE_SEPARATION = 40;
const MARGIN = 24;

export type LayoutNode = { id: string; x: number; y: number; width: number; height: number };
export type LayoutEdge = {
  id: string;
  from: string;
  to: string;
  kind: AnalysisEdge['kind'];
  provenance: AnalysisEdge['provenance'];
};
export type GraphLayout = { nodes: LayoutNode[]; edges: LayoutEdge[]; width: number; height: number };

/** Code-point order, never `localeCompare`: the same input gives the same layout in every locale. */
export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A stable id for an edge. Two edges between the same components differ in kind or provenance. */
export function edgeId(edge: Pick<AnalysisEdge, 'from' | 'to' | 'kind' | 'provenance'>): string {
  return `${edge.from}->${edge.to}:${edge.kind}:${edge.provenance}`;
}

/**
 * Left-to-right layered layout of an analysis (dagre). Pure: nodes and edges are sorted by code point before they
 * enter dagre, sizes are fixed and the positions are integers (top-left corner of each node), so any ordering of
 * the same input gives identical output. An edge whose end is not a component (for example an excluded one) is
 * left out of the drawing; the table alternative still lists it.
 */
export function layoutAnalysis(input: {
  components: readonly Pick<AnalysisComponent, 'name'>[];
  edges: readonly Pick<AnalysisEdge, 'from' | 'to' | 'kind' | 'provenance'>[];
}): GraphLayout {
  const names = [...new Set(input.components.map((c) => c.name))].sort(compareCodePoints);
  const known = new Set(names);
  const edges: LayoutEdge[] = input.edges
    .filter((e) => known.has(e.from) && known.has(e.to))
    .map((e) => ({ id: edgeId(e), from: e.from, to: e.to, kind: e.kind, provenance: e.provenance }))
    .sort((a, b) => compareCodePoints(a.id, b.id));

  const graph = new Graph({ multigraph: true });
  graph.setGraph({
    rankdir: 'LR',
    ranksep: RANK_SEPARATION,
    nodesep: NODE_SEPARATION,
    marginx: MARGIN,
    marginy: MARGIN,
  });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const name of names) graph.setNode(name, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const edge of edges) graph.setEdge(edge.from, edge.to, {}, edge.id);
  layout(graph);

  const nodes = names.map((name) => {
    // dagre types node labels as `any`; after `layout` every node has a center point.
    const placed = graph.node(name) as { x: number; y: number };
    return {
      id: name,
      x: Math.round(placed.x - NODE_WIDTH / 2),
      y: Math.round(placed.y - NODE_HEIGHT / 2),
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    };
  });
  const width = nodes.reduce((max, n) => Math.max(max, n.x + n.width), 0) + MARGIN;
  const height = nodes.reduce((max, n) => Math.max(max, n.y + n.height), 0) + MARGIN;
  return { nodes, edges, width, height };
}
