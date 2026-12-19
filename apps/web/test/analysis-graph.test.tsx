import type { AnalysisResult } from '@cloudforge/contracts';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AnalysisGraph, buildFlowGraph } from '../src/components/domain/AnalysisGraph';
import { DEMO_ANALYSIS } from './fixtures/demo-analysis';

describe('AnalysisGraph', () => {
  it('lists every component with type, exposure, port and confidence in a captioned table', () => {
    render(<AnalysisGraph result={DEMO_ANALYSIS} />);
    const table = screen.getByRole('table', { name: 'Components in the analysis graph' });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(1 + DEMO_ANALYSIS.components.length);
    const web = within(table).getByRole('rowheader', { name: 'web' }).closest('tr');
    expect(web?.textContent).toContain('Container service');
    expect(web?.textContent).toContain('Public');
    expect(web?.textContent).toContain('3000');
    expect(web?.textContent).toContain('Medium confidence');
    expect(within(table).getByRole('rowheader', { name: 'db' }).closest('tr')?.textContent).toContain(
      'Low confidence',
    );
  });

  it('lists every edge with its provenance and confidence, and scopes the headers', () => {
    render(<AnalysisGraph result={DEMO_ANALYSIS} />);
    const table = screen.getByRole('table', {
      name: 'Dependencies between components in the analysis graph',
    });
    const body = within(table).getAllByRole('row').slice(1);
    expect(body).toHaveLength(DEMO_ANALYSIS.edges.length);
    const text = body.map((r) => r.textContent).join('|');
    expect(text).toContain('Compose depends_on');
    expect(text).toContain('Manifest');
    expect(text).toContain('Inferred from an env host');
    expect(text).toContain('Override');
    expect(text).toContain('Low confidence');
    for (const header of within(table).getAllByRole('columnheader')) {
      expect(header.getAttribute('scope')).toBe('col');
    }
    for (const header of within(table).getAllByRole('rowheader')) {
      expect(header.getAttribute('scope')).toBe('row');
    }
  });

  it('says in text how provenance is drawn, plus the border legend', () => {
    render(<AnalysisGraph result={DEMO_ANALYSIS} />);
    const legend = screen.getByRole('list', { name: 'Legend' });
    expect(legend.textContent).toContain('Solid line');
    expect(legend.textContent).toContain('Dashed line');
    expect(legend.textContent).toContain('Dotted line');
    expect(legend.textContent).toContain('Thick border');
  });

  it('draws focusable nodes with a spoken label of name, type and confidence', () => {
    const { container } = render(<AnalysisGraph result={DEMO_ANALYSIS} />);
    const web = container.querySelector('[aria-label="web, container service, Medium confidence"]');
    const db = container.querySelector('[aria-label="db, Postgres database, Low confidence"]');
    expect(web).not.toBeNull();
    expect(db).not.toBeNull();
    expect(web?.getAttribute('tabindex')).toBe('0');
    expect(db?.getAttribute('tabindex')).toBe('0');
  });

  it('styles edges by provenance: solid, dashed and dotted', () => {
    const { edges } = buildFlowGraph(DEMO_ANALYSIS);
    const dash = (provenance: string) =>
      edges.find((e) => e.id.endsWith(`:${provenance}`))?.style?.strokeDasharray;
    expect(dash('manifest')).toBeUndefined();
    expect(dash('compose.depends_on')).toBeUndefined();
    expect(dash('inferred.env_host')).toBe('8 5');
    expect(dash('override')).toBe('2 5');
    expect(edges).toHaveLength(4);
    expect(edges.every((e) => (e.ariaLabel ?? '').length > 0)).toBe(true);
  });

  it('gives every node its layout size, so it renders without measuring', () => {
    const { nodes } = buildFlowGraph(DEMO_ANALYSIS);
    expect(nodes).toHaveLength(3);
    for (const node of nodes) {
      expect(node.width).toBe(220);
      expect(node.height).toBe(76);
      expect(Number.isInteger(node.position.x)).toBe(true);
    }
  });

  it('keeps the React Flow attribution', () => {
    const { container } = render(<AnalysisGraph result={DEMO_ANALYSIS} />);
    expect(container.querySelector('.react-flow__attribution')).not.toBeNull();
  });

  it('says so when there are no dependencies, and still renders without components', () => {
    const empty: AnalysisResult = { ...DEMO_ANALYSIS, components: [], edges: [] };
    render(<AnalysisGraph result={empty} />);
    expect(screen.getByText('No dependencies were found.')).toBeTruthy();
  });
});
