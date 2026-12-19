import { ENVIRONMENT_STATUSES } from '@cloudforge/contracts';
import type { EnvironmentStatus } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { assertTransition } from '../src/domain/state-machines.js';
import {
  classifyObservation,
  decideReconcile,
  hasEnvironmentEdge,
} from '../src/domain/reconcile-decision.js';
import type {
  Observation,
  ObservedRef,
  ReconcileDecisionInput,
  ReconcileReason,
} from '../src/domain/reconcile-decision.js';

const ENV = '6f0b7c9e-1d2a-4b3c-8d4e-5f6a7b8c9d0e';
const OTHER = '00000000-0000-4000-8000-000000000000';

const obs = (
  classification: Observation['classification'],
  healthy: boolean | null,
  error: string | null = null,
): Observation => ({ classification, orphans: [], healthy, error });

const input = (o: Partial<ReconcileDecisionInput> & Pick<ReconcileDecisionInput, 'reason' | 'observation'>) =>
  decideReconcile({
    envStatus: 'provisioning',
    consecutiveHealthFailures: 0,
    deleteIntent: false,
    reDestroyCount: 0,
    ...o,
  });

describe('decideReconcile: the rows of QUEUE_AND_WORKER 5.5', () => {
  it('apply unknown, consistent and healthy: environment ready, plan applied', () => {
    expect(input({ reason: 'outcome_unknown_apply', observation: obs('consistent', true) })).toEqual({
      env: 'ready',
      plan: 'applied',
      newOperation: null,
      consecutiveHealthFailures: 0,
    });
  });

  it.each([
    ['partial', null],
    ['absent', null],
    ['consistent', false],
  ] as const)('apply unknown, %s with health %s: environment failed, plan failed', (c, healthy) => {
    expect(input({ reason: 'outcome_unknown_apply', observation: obs(c, healthy) })).toMatchObject({
      env: 'failed',
      plan: 'failed',
      newOperation: null,
    });
  });

  it('destroy unknown, absent: environment deleted', () => {
    expect(
      input({
        reason: 'outcome_unknown_destroy',
        envStatus: 'deleting',
        deleteIntent: true,
        observation: obs('absent', null),
      }),
    ).toMatchObject({ env: 'deleted', newOperation: null });
  });

  it.each([0, 1])('destroy unknown, still present, intent set, %i re-destroys: a new destroy', (n) => {
    expect(
      input({
        reason: 'outcome_unknown_destroy',
        envStatus: 'deleting',
        deleteIntent: true,
        reDestroyCount: n,
        observation: obs('partial', null),
      }),
    ).toMatchObject({ env: 'unchanged', newOperation: 'destroy' });
  });

  it('destroy unknown, still present, two re-destroys already: needs_intervention', () => {
    expect(
      input({
        reason: 'outcome_unknown_destroy',
        envStatus: 'deleting',
        deleteIntent: true,
        reDestroyCount: 2,
        observation: obs('consistent', null),
      }),
    ).toMatchObject({ env: 'needs_intervention', newOperation: null });
  });

  it('destroy unknown, still present, no delete intent: needs_intervention', () => {
    expect(
      input({
        reason: 'outcome_unknown_destroy',
        envStatus: 'deleting',
        deleteIntent: false,
        observation: obs('partial', null),
      }),
    ).toMatchObject({ env: 'needs_intervention', newOperation: null });
  });

  it('periodic healthy: ready and the failure count back to 0', () => {
    expect(
      input({
        reason: 'periodic',
        envStatus: 'degraded',
        consecutiveHealthFailures: 3,
        observation: obs('consistent', true),
      }),
    ).toEqual({ env: 'ready', plan: 'unchanged', newOperation: null, consecutiveHealthFailures: 0 });
    expect(
      input({
        reason: 'periodic',
        envStatus: 'ready',
        consecutiveHealthFailures: 2,
        observation: obs('consistent', true),
      }),
    ).toMatchObject({ env: 'unchanged', consecutiveHealthFailures: 0 });
  });

  it('periodic unhealthy: the count rises and the third failure degrades the environment', () => {
    const run = (failures: number, o: Observation) =>
      input({ reason: 'periodic', envStatus: 'ready', consecutiveHealthFailures: failures, observation: o });
    expect(run(0, obs('consistent', false))).toMatchObject({
      env: 'unchanged',
      consecutiveHealthFailures: 1,
    });
    expect(run(1, obs('consistent', false))).toMatchObject({
      env: 'unchanged',
      consecutiveHealthFailures: 2,
    });
    expect(run(2, obs('consistent', false))).toMatchObject({ env: 'degraded', consecutiveHealthFailures: 3 });
  });

  it('periodic: an inconsistent observation counts as one unhealthy check', () => {
    expect(
      input({
        reason: 'periodic',
        envStatus: 'ready',
        consecutiveHealthFailures: 2,
        observation: obs('partial', null),
      }),
    ).toMatchObject({ env: 'degraded', consecutiveHealthFailures: 3 });
  });

  it('a degraded environment stays degraded while the checks keep failing', () => {
    expect(
      input({
        reason: 'periodic',
        envStatus: 'degraded',
        consecutiveHealthFailures: 3,
        observation: obs('consistent', false),
      }),
    ).toMatchObject({ env: 'unchanged', consecutiveHealthFailures: 4 });
  });

  it('admin from needs_intervention: ready when consistent and healthy, failed otherwise', () => {
    const run = (o: Observation) =>
      input({ reason: 'admin', envStatus: 'needs_intervention', observation: o });
    expect(run(obs('consistent', true)).env).toBe('ready');
    expect(run(obs('partial', null)).env).toBe('failed');
    expect(run(obs('absent', null)).env).toBe('failed');
    expect(run(obs('consistent', false)).env).toBe('failed');
  });

  it.each(['outcome_unknown_apply', 'outcome_unknown_destroy', 'periodic', 'admin'] as const)(
    'an observation error decides nothing (%s)',
    (reason) => {
      expect(
        input({ reason, envStatus: 'needs_intervention', observation: obs('absent', null, 'boom') }),
      ).toEqual({ env: 'unchanged', plan: 'unchanged', newOperation: null, consecutiveHealthFailures: 0 });
    },
  );
});

describe('decideReconcile: pack gaps decided by the owner', () => {
  it('stays unchanged where the table names an environment status without an edge', () => {
    const run = (reason: ReconcileReason, envStatus: EnvironmentStatus, o: Observation) =>
      input({ reason, envStatus, observation: o }).env;
    expect(run('admin', 'failed', obs('consistent', true))).toBe('unchanged'); // failed -> ready
    expect(run('admin', 'ready', obs('partial', null))).toBe('unchanged'); // ready -> failed
    expect(run('admin', 'degraded', obs('partial', null))).toBe('unchanged'); // degraded -> failed
  });

  it('a delete intent deletes only from deleting and only when nothing is left', () => {
    const run = (envStatus: EnvironmentStatus, o: Observation) =>
      input({ reason: 'admin', envStatus, deleteIntent: true, observation: o }).env;
    expect(run('deleting', obs('absent', null))).toBe('deleted');
    expect(run('ready', obs('absent', null))).toBe('unchanged');
    expect(run('failed', obs('absent', null))).toBe('unchanged');
    expect(run('deleting', obs('partial', null))).toBe('unchanged');
  });

  it('every output other than unchanged is an edge of the environment state table', () => {
    const reasons: ReconcileReason[] = [
      'outcome_unknown_apply',
      'outcome_unknown_destroy',
      'periodic',
      'admin',
    ];
    const observations: Observation[] = [
      obs('consistent', true),
      obs('consistent', false),
      obs('partial', null),
      obs('absent', null),
      obs('absent', null, 'error'),
    ];
    let checked = 0;
    for (const reason of reasons) {
      for (const envStatus of ENVIRONMENT_STATUSES) {
        for (const observation of observations) {
          for (const failures of [0, 2, 3]) {
            for (const deleteIntent of [false, true]) {
              for (const reDestroyCount of [0, 1, 2]) {
                const d = decideReconcile({
                  reason,
                  observation,
                  envStatus,
                  consecutiveHealthFailures: failures,
                  deleteIntent,
                  reDestroyCount,
                });
                if (d.env === 'unchanged') continue;
                expect(() => {
                  assertTransition('environment', envStatus, d.env);
                }).not.toThrow();
                expect(hasEnvironmentEdge(envStatus, d.env)).toBe(true);
                checked += 1;
              }
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it('a plan decision only ever names applied or failed', () => {
    const d = input({ reason: 'outcome_unknown_apply', observation: obs('consistent', true) });
    expect(['applied', 'failed', 'unchanged']).toContain(d.plan);
  });
});

const res = (address: string | null, env: string, present = true): ObservedRef => ({
  address,
  type: 'sim_container',
  providerId: `id-${String(address)}`,
  labels: { 'cloudforge.env': env },
  present,
});

describe('classifyObservation', () => {
  const expected = ['a', 'b'];

  it('consistent: every expected resource is present', () => {
    expect(
      classifyObservation({ environmentId: ENV, expected, observed: [res('a', ENV), res('b', ENV)] }),
    ).toEqual({ classification: 'consistent', orphans: [] });
  });

  it('partial: some expected resources are missing', () => {
    expect(classifyObservation({ environmentId: ENV, expected, observed: [res('a', ENV)] })).toMatchObject({
      classification: 'partial',
    });
  });

  it('absent: no expected resource is present, or nothing was observed', () => {
    expect(classifyObservation({ environmentId: ENV, expected, observed: [] }).classification).toBe('absent');
    expect(
      classifyObservation({ environmentId: ENV, expected, observed: [res('a', ENV, false)] }).classification,
    ).toBe('absent');
  });

  it('orphans: owned, present resources the plan does not know, including one without an address', () => {
    const result = classifyObservation({
      environmentId: ENV,
      expected,
      observed: [res('a', ENV), res('b', ENV), res('x', ENV), res(null, ENV)],
    });
    expect(result.classification).toBe('consistent');
    expect(result.orphans.map((o) => o.address)).toEqual(['x', null]);
  });

  it('resources of another environment are neither expected nor orphans', () => {
    const result = classifyObservation({
      environmentId: ENV,
      expected,
      observed: [res('a', OTHER), res('b', OTHER), res('x', OTHER)],
    });
    expect(result).toEqual({ classification: 'absent', orphans: [] });
  });

  it('nothing expected: absent, and an owned resource is an orphan', () => {
    expect(
      classifyObservation({ environmentId: ENV, expected: [], observed: [res('x', ENV)] }),
    ).toMatchObject({
      classification: 'absent',
      orphans: [{ address: 'x' }],
    });
  });

  it('after a destroy, a leftover owned resource keeps the environment from being absent', () => {
    expect(
      classifyObservation({
        environmentId: ENV,
        expected: [],
        observed: [res('x', ENV)],
        orphansCountAsPresent: true,
      }).classification,
    ).toBe('partial');
    expect(
      classifyObservation({ environmentId: ENV, expected: [], observed: [], orphansCountAsPresent: true })
        .classification,
    ).toBe('absent');
  });
});
