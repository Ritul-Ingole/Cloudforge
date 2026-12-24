import { describe, expect, it } from 'vitest';
import { summarizePlan } from '../src/services/diagnostics.js';

const document = {
  inputs: { action: 'create', targetKind: 'local_docker' },
  graph: {
    nodes: [
      { id: 'api', label: 'api', type: 'container-service', expose: 'internal', size: 'xs', port: 8080 },
      { id: 'db', label: 'db', type: 'postgres', expose: 'internal', size: 's', port: 5432 },
    ],
    edges: [],
  },
  selected: {
    ir: { moduleInstances: [{ instance: 'a' }, { instance: 'b' }, { instance: 'c' }, { instance: 'd' }] },
  },
  issues: [{ message: 'never copied' }],
};

describe('summarizePlan', () => {
  it('keeps the components, the change count and the target kind, and nothing else', () => {
    const out = summarizePlan(document);
    expect(out).toEqual({
      plan: {
        components: [
          { name: 'api', type: 'container-service', port: 8080, expose: 'internal', size: 'xs' },
          { name: 'db', type: 'postgres', port: 5432, expose: 'internal', size: 's' },
        ],
        changeCounts: { create: 4 },
      },
      targetKind: 'local_docker',
    });
    expect(JSON.stringify(out)).not.toContain('never copied');
  });

  it('counts an update as an update', () => {
    const out = summarizePlan({ ...document, inputs: { action: 'update', targetKind: 'simulated' } });
    expect(out?.plan.changeCounts).toEqual({ update: 4 });
    expect(out?.targetKind).toBe('simulated');
  });

  it.each([
    ['null', null],
    ['a rejected document without a graph', { inputs: { action: 'create' }, status: 'rejected', issues: [] }],
    ['a string', 'x'],
  ])('returns null for %s', (_label, value) => {
    expect(summarizePlan(value)).toBeNull();
  });
});
