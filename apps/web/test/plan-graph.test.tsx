import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PlanGraph, PlanResources, buildPlanFlow } from '../src/components/domain/PlanGraph';
import { parsePlanDocument } from '../src/lib/plan-document';
import { makePlan } from './plans-fixtures';

const parsed = parsePlanDocument(makePlan().document);
const graph = parsed.graph ?? { nodes: [], edges: [] };

describe('buildPlanFlow', () => {
  it('lays the real captured graph out left to right with fixed sizes and integer positions', () => {
    const flow = buildPlanFlow(graph);
    expect(flow.nodes.map((n) => n.id)).toEqual(['api', 'db', 'web']);
    for (const node of flow.nodes) {
      expect(node.width).toBe(220);
      expect(node.height).toBe(76);
      expect(Number.isInteger(node.position.x)).toBe(true);
      expect(Number.isInteger(node.position.y)).toBe(true);
    }
    const x = (id: string) => flow.nodes.find((n) => n.id === id)?.position.x ?? NaN;
    // web depends on api, and api on db: dependencies are on the right.
    expect(x('web')).toBeLessThan(x('api'));
    expect(x('api')).toBeLessThan(x('db'));
  });

  it('labels each edge with its vias and gives the same result for shuffled input', () => {
    const flow = buildPlanFlow(graph);
    expect(flow.edges.map((e) => [e.id, e.label])).toEqual([
      ['api->db', 'DATABASE_URL'],
      ['web->api', 'API_URL'],
    ]);
    const shuffled = buildPlanFlow({ nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() });
    expect(shuffled.nodes.map((n) => [n.id, n.position])).toEqual(flow.nodes.map((n) => [n.id, n.position]));
    expect(shuffled.edges.map((e) => e.id)).toEqual(flow.edges.map((e) => e.id));
  });

  it('joins several vias with a comma and leaves no label when there are none', () => {
    const flow = buildPlanFlow({
      nodes: graph.nodes,
      edges: [
        { from: 'api', to: 'db', kinds: ['reference'], vias: ['A', 'B'] },
        { from: 'web', to: 'api', kinds: ['dependsOn'], vias: [] },
      ],
    });
    expect(flow.edges[0]?.label).toBe('A, B');
    expect(flow.edges[1]?.label).toBeUndefined();
  });

  it('leaves out an edge whose end is not a node, and sorts by code point (not by locale)', () => {
    const nodes = ['b', 'B', 'a'].map((id) => ({
      id,
      label: id,
      type: 'container-service' as const,
      expose: 'internal' as const,
      size: 'xs',
      port: null,
    }));
    const flow = buildPlanFlow({ nodes, edges: [{ from: 'a', to: 'ghost', kinds: [], vias: [] }] });
    expect(flow.nodes.map((n) => n.id)).toEqual(['B', 'a', 'b']);
    expect(flow.edges).toEqual([]);
  });

  it('gives nodes a spoken label and styles public and internal differently', () => {
    const flow = buildPlanFlow(graph);
    expect(flow.nodes.find((n) => n.id === 'web')?.ariaLabel).toBe('web, Container service, public');
    expect(flow.nodes.find((n) => n.id === 'db')?.ariaLabel).toBe('db, Postgres database, internal');
    expect(flow.nodes.every((n) => n.focusable === true)).toBe(true);
  });
});

describe('PlanGraph text alternative', () => {
  it('lists every component and every dependency with its variables in tables', () => {
    render(<PlanGraph graph={graph} />);
    const components = screen.getByRole('table', { name: 'Components in the plan graph' });
    const rows = within(components).getAllByRole('row');
    expect(rows).toHaveLength(4);
    expect(rows[1]?.textContent).toContain('api');
    expect(rows[3]?.textContent).toContain('Public');
    const edges = screen.getByRole('table', { name: 'Dependencies between components in the plan graph' });
    expect(within(edges).getByText('DATABASE_URL')).toBeTruthy();
    expect(within(edges).getByText('API_URL')).toBeTruthy();
  });

  it('has a legend in text and says so when there is no graph', () => {
    const { unmount } = render(<PlanGraph graph={graph} />);
    expect(screen.getByRole('list', { name: 'Legend' }).textContent).toContain(
      'Dashed border: internal component',
    );
    unmount();
    render(<PlanGraph graph={null} />);
    expect(screen.getByText('The graph is not available for this plan.')).toBeTruthy();
  });
});

describe('PlanResources', () => {
  it('groups the resources by module instance in code-point order', () => {
    render(<PlanResources resources={parsed.selected?.resources ?? []} />);
    const groups = screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'));
    expect(groups).toEqual(['Resources of api', 'Resources of db', 'Resources of env', 'Resources of web']);
    const env = screen.getByRole('region', { name: 'Resources of env' });
    expect(within(env).getByText('module.env.sim_network.this')).toBeTruthy();
    expect(within(env).getByText('Environment')).toBeTruthy();
  });

  it('says so when no resources are listed', () => {
    render(<PlanResources resources={[]} />);
    expect(screen.getByText('No resources are listed for this plan.')).toBeTruthy();
  });
});
