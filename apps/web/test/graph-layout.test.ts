import { describe, expect, it } from 'vitest';
import { NODE_HEIGHT, NODE_WIDTH, compareCodePoints, edgeId, layoutAnalysis } from '../src/lib/graph-layout';
import { DEMO_ANALYSIS } from './fixtures/demo-analysis';

/** A fixed, reproducible shuffle (no randomness in tests). */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

describe('layoutAnalysis', () => {
  const layout = layoutAnalysis(DEMO_ANALYSIS);

  it('places every component once, sorted by code point, with the fixed size', () => {
    expect(layout.nodes.map((n) => n.id)).toEqual(['api', 'db', 'web']);
    for (const node of layout.nodes) {
      expect(node.width).toBe(NODE_WIDTH);
      expect(node.height).toBe(NODE_HEIGHT);
    }
  });

  it('uses integer positions', () => {
    for (const node of layout.nodes) {
      expect(Number.isInteger(node.x)).toBe(true);
      expect(Number.isInteger(node.y)).toBe(true);
    }
    expect(Number.isInteger(layout.width)).toBe(true);
    expect(Number.isInteger(layout.height)).toBe(true);
  });

  it('lays dependencies out from left to right: web, then api, then db', () => {
    const x = Object.fromEntries(layout.nodes.map((n) => [n.id, n.x]));
    expect(x['web']).toBeLessThan(x['api'] ?? 0);
    expect(x['api']).toBeLessThan(x['db'] ?? 0);
  });

  it('keeps all four edges, sorted by their id', () => {
    expect(layout.edges.map((e) => e.id)).toEqual([...layout.edges.map((e) => e.id)].sort(compareCodePoints));
    expect(layout.edges).toHaveLength(4);
    expect(layout.edges.filter((e) => e.from === 'api' && e.to === 'db')).toHaveLength(2);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('gives identical output for shuffled input (seed %i)', (seed) => {
    const again = layoutAnalysis({
      components: shuffled(DEMO_ANALYSIS.components, seed),
      edges: shuffled(DEMO_ANALYSIS.edges, seed + 100),
    });
    expect(again).toEqual(layout);
    expect(JSON.stringify(again)).toBe(JSON.stringify(layout));
  });

  it('does not depend on anything but its input (two calls agree)', () => {
    expect(layoutAnalysis(DEMO_ANALYSIS)).toEqual(layout);
  });

  it('leaves out an edge whose end is not a component, and handles an empty analysis', () => {
    const partial = layoutAnalysis({
      components: [{ name: 'api' }],
      edges: [{ from: 'api', to: 'ghost', kind: 'dependsOn', provenance: 'manifest' }],
    });
    expect(partial.edges).toEqual([]);
    expect(partial.nodes).toHaveLength(1);
    const empty = layoutAnalysis({ components: [], edges: [] });
    expect(empty.nodes).toEqual([]);
    expect(empty.edges).toEqual([]);
  });

  it('sorts by code point, not by locale', () => {
    expect(compareCodePoints('Z', 'a')).toBe(-1);
    expect(compareCodePoints('a', 'Z')).toBe(1);
    expect(compareCodePoints('é', 'f')).toBe(1);
    expect(compareCodePoints('a', 'a')).toBe(0);
    const out = layoutAnalysis({
      components: [{ name: 'b' }, { name: 'Z' }, { name: 'é' }, { name: 'a' }],
      edges: [],
    });
    expect(out.nodes.map((n) => n.id)).toEqual(['Z', 'a', 'b', 'é']);
  });

  it('builds a stable edge id', () => {
    expect(edgeId({ from: 'a', to: 'b', kind: 'dependsOn', provenance: 'override' })).toBe(
      'a->b:dependsOn:override',
    );
  });
});
