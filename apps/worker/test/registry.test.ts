import { describe, expect, it } from 'vitest';
import { phaseRank, UNSAFE_PHASES } from '../src/consumer/outcome.js';
import { analyzeHandler } from '../src/handlers/analyze.js';
import { applyHandler } from '../src/handlers/apply.js';
import { destroyHandler } from '../src/handlers/destroy.js';
import { noopHandler } from '../src/handlers/noop.js';
import { prepareHandler } from '../src/handlers/prepare.js';
import { createRegistry } from '../src/handlers/registry.js';

describe('handler registry', () => {
  it('registers the noop handler for the types without a real handler only when NODE_ENV is exactly "test"', () => {
    const test = createRegistry('test');
    expect(Object.keys(test).sort()).toEqual(['analyze', 'apply', 'destroy', 'prepare', 'reconcile']);
    expect(test.apply).toBe(applyHandler);
    expect(test.destroy).toBe(destroyHandler);
    expect(test.reconcile).toBe(noopHandler);
    for (const env of ['development', 'production', 'Test', 'testing', '']) {
      expect(createRegistry(env)).toEqual({
        analyze: analyzeHandler,
        apply: applyHandler,
        destroy: destroyHandler,
        prepare: prepareHandler,
      });
    }
  });

  it('always registers the real analyze, apply, destroy and prepare handlers', () => {
    for (const env of ['test', 'production']) {
      expect(createRegistry(env).analyze).toBe(analyzeHandler);
      expect(createRegistry(env).apply).toBe(applyHandler);
      expect(createRegistry(env).destroy).toBe(destroyHandler);
      expect(createRegistry(env).prepare).toBe(prepareHandler);
    }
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
