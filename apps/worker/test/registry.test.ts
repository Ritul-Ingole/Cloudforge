import { describe, expect, it } from 'vitest';
import { phaseRank, UNSAFE_PHASES } from '../src/consumer/outcome.js';
import { analyzeHandler } from '../src/handlers/analyze.js';
import { applyHandler } from '../src/handlers/apply.js';
import { destroyHandler } from '../src/handlers/destroy.js';
import { prepareHandler } from '../src/handlers/prepare.js';
import { reconcileHandler } from '../src/handlers/reconcile.js';
import { createRegistry } from '../src/handlers/registry.js';

describe('handler registry', () => {
  it('registers a real handler for every type, and the same set in every NODE_ENV', () => {
    const real = {
      analyze: analyzeHandler,
      apply: applyHandler,
      destroy: destroyHandler,
      prepare: prepareHandler,
      reconcile: reconcileHandler,
    };
    expect(createRegistry('test')).toEqual(real);
    for (const env of ['development', 'production', 'Test', 'testing', '']) {
      expect(createRegistry(env)).toEqual(real);
    }
  });

  it('always registers the real analyze, apply, destroy, prepare and reconcile handlers', () => {
    for (const env of ['test', 'production']) {
      expect(createRegistry(env).analyze).toBe(analyzeHandler);
      expect(createRegistry(env).apply).toBe(applyHandler);
      expect(createRegistry(env).destroy).toBe(destroyHandler);
      expect(createRegistry(env).prepare).toBe(prepareHandler);
      expect(createRegistry(env).reconcile).toBe(reconcileHandler);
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
