import { describe, expect, it } from 'vitest';
import { phaseRank, UNSAFE_PHASES } from '../src/consumer/outcome.js';
import { analyzeHandler } from '../src/handlers/analyze.js';
import { noopHandler } from '../src/handlers/noop.js';
import { createRegistry } from '../src/handlers/registry.js';

describe('handler registry', () => {
  it('registers the noop handler for the types without a real handler only when NODE_ENV is exactly "test"', () => {
    const test = createRegistry('test');
    expect(Object.keys(test).sort()).toEqual(['analyze', 'apply', 'destroy', 'prepare', 'reconcile']);
    expect(test.apply).toBe(noopHandler);
    for (const env of ['development', 'production', 'Test', 'testing', '']) {
      expect(createRegistry(env)).toEqual({ analyze: analyzeHandler });
    }
  });

  it('always registers the real analyze handler', () => {
    expect(createRegistry('test').analyze).toBe(analyzeHandler);
    expect(createRegistry('production').analyze).toBe(analyzeHandler);
  });
});

describe('outcome helpers', () => {
  it('names one unsafe phase for apply and destroy only', () => {
    expect(UNSAFE_PHASES).toEqual({ apply: 'provision', destroy: 'destroy' });
  });

  it('ranks phases in execution order and returns -1 for an unknown phase', () => {
    expect(phaseRank('apply', 'provision')).toBeLessThan(phaseRank('apply', 'verify_health'));
    expect(phaseRank('apply', 'nope')).toBe(-1);
  });
});
