import { describe, expect, it } from 'vitest';
import { classOf, phaseRank, UNSAFE_PHASES } from '../src/consumer/outcome.js';
import { createRegistry } from '../src/handlers/registry.js';

describe('handler registry', () => {
  it('registers the noop handler for every operation type only when NODE_ENV is exactly "test"', () => {
    expect(Object.keys(createRegistry('test')).sort()).toEqual([
      'analyze',
      'apply',
      'destroy',
      'prepare',
      'reconcile',
    ]);
    for (const env of ['development', 'production', 'Test', 'testing', '']) {
      expect(createRegistry(env)).toEqual({});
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

  it('takes the failure class from FAILURE_CODES and treats a missing class as non-retryable', () => {
    expect(classOf('SOURCE_FETCH_FAILED')).toBe('retryable');
    expect(classOf('TF_TIMEOUT')).toBe('uncertain');
    expect(classOf('CANCELLED')).toBe('non_retryable');
  });
});
